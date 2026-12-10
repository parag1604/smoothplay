// vt-smooth: frame-rate conversion filter using Apple's VideoToolbox
// VTFrameRateConversion (machine-learning frame interpolation).
//
// Reads raw frames from stdin, writes frames at the output rate to stdout:
//   vt-smooth --size 1920x1080 --format nv12|p010 --in-fps 24000/1001 --out-fps 60000/1001
//             [--matrix 709|2020] [--transfer 709|pq|hlg] [--quality] [--cut 0.10] [--roundtrip]
// nv12 = 8-bit 4:2:0 biplanar, p010 = 10-bit 4:2:0 biplanar (MSB-aligned 16-bit),
// i.e. ffmpeg's -pix_fmt nv12 / p010le rawvideo.
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreVideo/CoreVideo.h>
#include <stdio.h>
#include <unistd.h>
#include <errno.h>

static void Die(NSString *msg, NSError *err) {
  fprintf(stderr, "vt-smooth: %s %s\n", msg.UTF8String, err ? err.localizedDescription.UTF8String : "");
  exit(1);
}

static BOOL ParseRate(const char *s, int64_t *num, int64_t *den) {
  long long a = 0, b = 1;
  if (sscanf(s, "%lld/%lld", &a, &b) < 1 || a <= 0 || b <= 0) return NO;
  *num = a; *den = b;
  return YES;
}

typedef struct { CFStringRef matrix, primaries, transfer; } ColorTags;

static void Tag(CVPixelBufferRef pb, ColorTags c) {
  CVBufferSetAttachment(pb, kCVImageBufferYCbCrMatrixKey, c.matrix, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey, c.primaries, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(pb, kCVImageBufferTransferFunctionKey, c.transfer, kCVAttachmentMode_ShouldPropagate);
}

static CVPixelBufferPoolRef MakePool(NSDictionary *attrs, int w, int h, OSType fmt) {
  NSMutableDictionary *a = attrs ? [attrs mutableCopy] : [NSMutableDictionary dictionary];
  a[(id)kCVPixelBufferWidthKey] = @(w);
  a[(id)kCVPixelBufferHeightKey] = @(h);
  if (fmt) a[(id)kCVPixelBufferPixelFormatTypeKey] = @(fmt);
  if (!a[(id)kCVPixelBufferIOSurfacePropertiesKey]) a[(id)kCVPixelBufferIOSurfacePropertiesKey] = @{};
  CVPixelBufferPoolRef pool = NULL;
  if (CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)a, &pool) != kCVReturnSuccess) Die(@"pool create failed", nil);
  return pool;
}

static CVPixelBufferRef NewBuf(CVPixelBufferPoolRef pool, ColorTags c) {
  CVPixelBufferRef pb = NULL;
  if (CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &pb) != kCVReturnSuccess) Die(@"buffer alloc failed", nil);
  Tag(pb, c);
  return pb;
}

static BOOL ReadFull(void *dst, size_t n) {
  uint8_t *p = dst;
  while (n) {
    ssize_t r = read(STDIN_FILENO, p, n);
    if (r <= 0) return NO;
    p += r; n -= (size_t)r;
  }
  return YES;
}

static void WriteFull(const void *src, size_t n) {
  const uint8_t *p = src;
  while (n) {
    ssize_t r = write(STDOUT_FILENO, p, n);
    if (r <= 0) { if (errno == EPIPE) exit(0); Die(@"write to stdout failed (encoder exited?)", nil); }  // EPIPE: player closed
    p += r; n -= (size_t)r;
  }
}

// Raw biplanar frame <-> CVPixelBuffer (row by row, honouring bytesPerRow).
static BOOL ReadFrame(CVPixelBufferRef pb, int w, int h, int bps) {
  CVPixelBufferLockBaseAddress(pb, 0);
  BOOL ok = YES;
  for (int plane = 0; plane < 2 && ok; plane++) {
    uint8_t *base = CVPixelBufferGetBaseAddressOfPlane(pb, plane);
    size_t stride = CVPixelBufferGetBytesPerRowOfPlane(pb, plane);
    int rows = plane ? h / 2 : h;
    for (int y = 0; y < rows && ok; y++) ok = ReadFull(base + y * stride, (size_t)w * bps);
  }
  CVPixelBufferUnlockBaseAddress(pb, 0);
  return ok;
}

static void WriteFrame(CVPixelBufferRef pb, int w, int h, int bps) {
  CVPixelBufferLockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
  for (int plane = 0; plane < 2; plane++) {
    const uint8_t *base = CVPixelBufferGetBaseAddressOfPlane(pb, plane);
    size_t stride = CVPixelBufferGetBytesPerRowOfPlane(pb, plane);
    int rows = plane ? h / 2 : h;
    for (int y = 0; y < rows; y++) WriteFull(base + y * stride, (size_t)w * bps);
  }
  CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
}

// Mean absolute luma difference on a sparse grid, normalised to 0..1.
static double LumaDiff(CVPixelBufferRef a, CVPixelBufferRef b, int w, int h, int bps) {
  CVPixelBufferLockBaseAddress(a, kCVPixelBufferLock_ReadOnly);
  CVPixelBufferLockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
  const uint8_t *pa = CVPixelBufferGetBaseAddressOfPlane(a, 0), *pb = CVPixelBufferGetBaseAddressOfPlane(b, 0);
  size_t sa = CVPixelBufferGetBytesPerRowOfPlane(a, 0), sb = CVPixelBufferGetBytesPerRowOfPlane(b, 0);
  double sum = 0; int n = 0;
  for (int gy = 0; gy < 72; gy++) {
    int y = (int)((gy + 0.5) * h / 72);
    for (int gx = 0; gx < 128; gx++) {
      int x = (int)((gx + 0.5) * w / 128);
      double va, vb;
      if (bps == 1) { va = pa[y * sa + x] / 255.0; vb = pb[y * sb + x] / 255.0; }
      else { va = ((const uint16_t *)(pa + y * sa))[x] / 65535.0; vb = ((const uint16_t *)(pb + y * sb))[x] / 65535.0; }
      sum += fabs(va - vb); n++;
    }
  }
  CVPixelBufferUnlockBaseAddress(a, kCVPixelBufferLock_ReadOnly);
  CVPixelBufferUnlockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
  return sum / n;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    int w = 0, h = 0;
    NSString *format = @"nv12", *matrix = @"709", *transfer = @"709";
    int64_t inNum = 24000, inDen = 1001, outNum = 60000, outDen = 1001;
    BOOL quality = NO, roundtrip = NO;
    double cutThresh = 0.10;
    double rtBuffer = 0;  // --realtime SEC: consumer plays in real time after SEC of lead
    for (int i = 1; i < argc; i++) {
      NSString *a = @(argv[i]);
      const char *v = i + 1 < argc ? argv[i + 1] : "";
      if ([a isEqualToString:@"--size"]) { sscanf(v, "%dx%d", &w, &h); i++; }
      else if ([a isEqualToString:@"--format"]) { format = @(v); i++; }
      else if ([a isEqualToString:@"--in-fps"]) { if (!ParseRate(v, &inNum, &inDen)) Die(@"bad --in-fps", nil); i++; }
      else if ([a isEqualToString:@"--out-fps"]) { if (!ParseRate(v, &outNum, &outDen)) Die(@"bad --out-fps", nil); i++; }
      else if ([a isEqualToString:@"--matrix"]) { matrix = @(v); i++; }
      else if ([a isEqualToString:@"--transfer"]) { transfer = @(v); i++; }
      else if ([a isEqualToString:@"--cut"]) { cutThresh = atof(v); i++; }
      else if ([a isEqualToString:@"--realtime"]) { rtBuffer = atof(v); i++; }
      else if ([a isEqualToString:@"--quality"]) quality = YES;
      else if ([a isEqualToString:@"--roundtrip"]) roundtrip = YES;
      else Die([@"unknown option " stringByAppendingString:a], nil);
    }
    if (w <= 0 || h <= 0 || (w & 1) || (h & 1)) Die(@"--size WxH (even) is required", nil);
    BOOL p010 = [format isEqualToString:@"p010"];
    int bps = p010 ? 2 : 1;
    OSType yuvFmt = p010 ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    BOOL wide = [matrix isEqualToString:@"2020"];
    ColorTags tags = {
      wide ? kCVImageBufferYCbCrMatrix_ITU_R_2020 : kCVImageBufferYCbCrMatrix_ITU_R_709_2,
      wide ? kCVImageBufferColorPrimaries_ITU_R_2020 : kCVImageBufferColorPrimaries_ITU_R_709_2,
      [transfer isEqualToString:@"pq"] ? kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ
        : [transfer isEqualToString:@"hlg"] ? kCVImageBufferTransferFunction_ITU_R_2100_HLG
        : kCVImageBufferTransferFunction_ITU_R_709_2,
    };

    if (!VTFrameRateConversionConfiguration.isSupported) Die(@"VTFrameRateConversion is not supported on this Mac", nil);
    VTFrameRateConversionConfiguration *cfg = [[VTFrameRateConversionConfiguration alloc]
        initWithFrameWidth:w frameHeight:h usePrecomputedFlow:NO
     qualityPrioritization:quality ? VTFrameRateConversionConfigurationQualityPrioritizationQuality
                                   : VTFrameRateConversionConfigurationQualityPrioritizationNormal
                  revision:VTFrameRateConversionConfiguration.defaultRevision];
    if (!cfg) Die(@"frame size not supported", nil);
    VTFrameProcessor *proc = [VTFrameProcessor new];
    NSError *err = nil;
    if (![proc startSessionWithConfiguration:cfg error:&err]) Die(@"startSession failed", err);

    VTPixelTransferSessionRef xfer;
    VTPixelTransferSessionCreate(NULL, &xfer);
    CVPixelBufferPoolRef yuvPool = MakePool(nil, w, h, yuvFmt);
    CVPixelBufferPoolRef srcPool = MakePool(cfg.sourcePixelBufferAttributes, w, h, 0);
    CVPixelBufferPoolRef dstPool = MakePool(cfg.destinationPixelBufferAttributes, w, h, 0);

    // Output frame n is at source position s = n * (in fps / out fps).
    const int64_t sNum = inNum * outDen, sDen = inDen * outNum;
    int64_t outN = 0, srcIdx = 0, interpCalls = 0, cuts = 0;
    CVPixelBufferRef prevYUV = NewBuf(yuvPool, tags), prevRGB = NULL;
    if (!ReadFrame(prevYUV, w, h, bps)) Die(@"no input frames", nil);
    prevRGB = NewBuf(srcPool, tags);
    VTPixelTransferSessionTransferImage(xfer, prevYUV, prevRGB);
    NSDate *t0 = [NSDate date];
    dispatch_queue_t writerQ = dispatch_queue_create("vt-smooth.writer", DISPATCH_QUEUE_SERIAL);
    dispatch_semaphore_t slots = dispatch_semaphore_create(3);  // jobs in flight
    VTPixelTransferSessionRef xferOut;  // the writer thread gets its own session
    VTPixelTransferSessionCreate(NULL, &xferOut);
    dispatch_semaphore_t jobDone = nil;
    // Real-time mode: estimate the player's buffer (media produced minus wall time
    // since playback began) and skip interpolation while it runs low.
    double tPlay = 0; BOOL degraded = NO; int64_t skipped = 0;

    for (;;) {
      CVPixelBufferRef curYUV = NewBuf(yuvPool, tags);
      BOOL eof = !ReadFrame(curYUV, w, h, bps);

      // Collect output phases that fall in [srcIdx, srcIdx + 1).
      NSMutableArray<NSNumber *> *phases = [NSMutableArray array];
      NSMutableArray<NSNumber *> *isSource = [NSMutableArray array];
      for (;;) {
        int64_t pos = outN * sNum;  // position * sDen
        if (pos / sDen != srcIdx) break;
        int64_t rem = pos % sDen;
        double ph = (double)rem / (double)sDen;
        [phases addObject:@(ph)];
        [isSource addObject:@(rem == 0 || eof)];
        outN++;
      }

      if (roundtrip) {
        // Debug: every output = source frame converted YUV -> RGhA -> YUV.
        for (NSUInteger k = 0; k < phases.count; k++) {
          CVPixelBufferRef o = NewBuf(yuvPool, tags);
          VTPixelTransferSessionTransferImage(xfer, prevRGB, o);
          WriteFrame(o, w, h, bps);
          CVPixelBufferRelease(o);
        }
        if (!eof) { CVPixelBufferRelease(prevRGB); prevRGB = NewBuf(srcPool, tags); VTPixelTransferSessionTransferImage(xfer, curYUV, prevRGB); }
      } else {
        BOOL cut = NO;
        NSMutableArray<NSNumber *> *interpPh = [NSMutableArray array];
        for (NSUInteger k = 0; k < phases.count; k++) if (!isSource[k].boolValue) [interpPh addObject:phases[k]];
        BOOL skip = NO;
        if (rtBuffer > 0) {
          double produced = (srcIdx + 1) * (double)inDen / (double)inNum;
          double now = -[t0 timeIntervalSinceNow];
          if (tPlay == 0 && produced >= rtBuffer) tPlay = now;
          if (tPlay > 0) {
            double lead = produced - (now - tPlay);
            if (degraded && lead > rtBuffer * 0.8) { degraded = NO; fprintf(stderr, "vt-smooth: caught up (lead %.1fs), smoothing resumed\n", lead); }
            else if (!degraded && lead < rtBuffer * 0.45) { degraded = YES; fprintf(stderr, "vt-smooth: falling behind (lead %.1fs), repeating frames until caught up\n", lead); }
          }
          skip = degraded;
        }
        if (!eof && interpPh.count) { double ld = LumaDiff(prevYUV, curYUV, w, h, bps); cut = ld > cutThresh || skip; if (skip) skipped++; if (getenv("VT_DEBUG_CUTS") && ld > cutThresh * 0.4) fprintf(stderr, "diff src %lld->%lld: %.3f%s\n", srcIdx, srcIdx + 1, ld, cut ? " CUT" : ""); }
        CVPixelBufferRef curRGB = NULL;
        NSMutableArray<VTFrameProcessorFrame *> *dsts = [NSMutableArray array];
        if (!eof && interpPh.count && !cut) {
          curRGB = NewBuf(srcPool, tags);
          VTPixelTransferSessionTransferImage(xfer, curYUV, curRGB);
          for (NSUInteger k = 0; k < interpPh.count; k++) {
            CVPixelBufferRef d = NewBuf(dstPool, tags);
            CMTime pts = CMTimeMakeWithSeconds((srcIdx + interpPh[k].doubleValue) * inDen / (double)inNum, 1000000);
            [dsts addObject:[[VTFrameProcessorFrame alloc] initWithBuffer:d presentationTimeStamp:pts]];
            CVPixelBufferRelease(d);
          }
          VTFrameProcessorFrame *f0 = [[VTFrameProcessorFrame alloc] initWithBuffer:prevRGB
              presentationTimeStamp:CMTimeMake(srcIdx * inDen, (int32_t)inNum)];
          VTFrameProcessorFrame *f1 = [[VTFrameProcessorFrame alloc] initWithBuffer:curRGB
              presentationTimeStamp:CMTimeMake((srcIdx + 1) * inDen, (int32_t)inNum)];
          VTFrameRateConversionParameters *p = [[VTFrameRateConversionParameters alloc]
              initWithSourceFrame:f0 nextFrame:f1 opticalFlow:nil interpolationPhase:interpPh
                   submissionMode:VTFrameRateConversionParametersSubmissionModeSequential destinationFrames:dsts];
          dispatch_semaphore_wait(slots, DISPATCH_TIME_FOREVER);
          dispatch_semaphore_t done = dispatch_semaphore_create(0);
          [proc processWithParameters:p completionHandler:^(id<VTFrameProcessorParameters> pp, NSError *e) {
            if (e) Die(@"interpolation failed", e);
            dispatch_semaphore_signal(done);
          }];
          jobDone = done;
          interpCalls++;
        } else {
          dispatch_semaphore_wait(slots, DISPATCH_TIME_FOREVER);
          jobDone = nil;
        }
        if (cut && !skip) cuts++;
        // Pipelined output: the writer queue waits for this job's interpolation,
        // converts and writes in order, while the main thread reads the next frame.
        CVPixelBufferRef A = CVPixelBufferRetain(prevYUV), B = CVPixelBufferRetain(curYUV);
        NSArray<NSNumber *> *phC = phases, *srcC = isSource;
        NSArray<VTFrameProcessorFrame *> *dstC = dsts;
        BOOL cutC = cut;
        dispatch_semaphore_t waitFor = jobDone;
        dispatch_async(writerQ, ^{
          if (waitFor) dispatch_semaphore_wait(waitFor, DISPATCH_TIME_FOREVER);
          NSUInteger di = 0;
          for (NSUInteger k = 0; k < phC.count; k++) {
            if (srcC[k].boolValue) { WriteFrame(A, w, h, bps); continue; }
            if (cutC) { WriteFrame(phC[k].doubleValue < 0.5 ? A : B, w, h, bps); continue; }
            CVPixelBufferRef o = NewBuf(yuvPool, tags);
            VTPixelTransferSessionTransferImage(xferOut, dstC[di++].buffer, o);
            WriteFrame(o, w, h, bps);
            CVPixelBufferRelease(o);
          }
          CVPixelBufferRelease(A);
          CVPixelBufferRelease(B);
          dispatch_semaphore_signal(slots);
        });
        if (curRGB) { CVPixelBufferRelease(prevRGB); prevRGB = curRGB; }
        else if (!eof) { CVPixelBufferRelease(prevRGB); prevRGB = NewBuf(srcPool, tags); VTPixelTransferSessionTransferImage(xfer, curYUV, prevRGB); }
      }
      if (eof) { CVPixelBufferRelease(curYUV); break; }
      CVPixelBufferRelease(prevYUV);
      prevYUV = curYUV;
      srcIdx++;
      if (srcIdx % 240 == 0) {
        double el = -[t0 timeIntervalSinceNow];
        fprintf(stderr, "vt-smooth: %lld source frames, %.1f src fps (%.2fx realtime), %lld scene cuts\n",
                srcIdx, srcIdx / el, srcIdx / el * inDen / (double)inNum, cuts);
      }
    }
    dispatch_sync(writerQ, ^{});  // flush pending output
    double el = -[t0 timeIntervalSinceNow];
    fprintf(stderr, "vt-smooth: done. %lld source -> %lld output frames, %lld interpolation calls, %lld cuts, %lld skipped (real-time), %.1fs (%.2fx realtime)\n",
            srcIdx + 1, outN, interpCalls, cuts, skipped, el, (srcIdx + 1) * inDen / (double)inNum / el);
    [proc endSession];
  }
  return 0;
}
