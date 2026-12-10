// vt-upscale: super-resolution filter using Apple's VideoToolbox
// VTLowLatencySuperResolutionScaler (machine-learning upscaling).
//
// Reads raw frames from stdin, writes upscaled frames to stdout:
//   vt-upscale --size 854x480 --format nv12|p010 [--scale 2|1.5] [--matrix 709|2020] [--transfer 709|pq|hlg]
//   vt-upscale --size 854x480 --bench 200      (synthetic speed test, no I/O)
//   vt-upscale --size 854x480 --scale 2 --check (prints the output size if supported, else exits 1)
// nv12 / p010 are ffmpeg's -pix_fmt nv12 / p010le rawvideo. The output size is
// the input size times --scale and is printed to stderr at start.
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreVideo/CoreVideo.h>
#include <stdio.h>
#include <unistd.h>
#include <errno.h>

static FILE *gErr;  // our messages; fd 2 itself is silenced (VideoToolbox logs noise there)

static void Die(NSString *msg, NSError *err) {
  fprintf(gErr, "vt-upscale: %s %s\n", msg.UTF8String, err ? err.localizedDescription.UTF8String : "");
  exit(1);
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
    if (r <= 0) { if (errno == EPIPE) exit(0); Die(@"write to stdout failed", nil); }
    p += r; n -= (size_t)r;
  }
}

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

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    gErr = fdopen(dup(STDERR_FILENO), "w");
    setvbuf(gErr, NULL, _IONBF, 0);
    if (!getenv("VT_UPSCALE_VERBOSE")) freopen("/dev/null", "w", stderr);
    int w = 0, h = 0, bench = 0, check = 0;
    float scale = 2;
    NSString *format = @"nv12", *matrix = @"709", *transfer = @"709";
    for (int i = 1; i < argc; i++) {
      NSString *a = @(argv[i]);
      const char *v = i + 1 < argc ? argv[i + 1] : "";
      if ([a isEqualToString:@"--size"]) { sscanf(v, "%dx%d", &w, &h); i++; }
      else if ([a isEqualToString:@"--format"]) { format = @(v); i++; }
      else if ([a isEqualToString:@"--scale"]) { scale = atof(v); i++; }
      else if ([a isEqualToString:@"--matrix"]) { matrix = @(v); i++; }
      else if ([a isEqualToString:@"--transfer"]) { transfer = @(v); i++; }
      else if ([a isEqualToString:@"--bench"]) { bench = atoi(v); i++; }
      else if ([a isEqualToString:@"--check"]) check = 1;
      else Die([@"unknown option " stringByAppendingString:a], nil);
    }
    if (w <= 0 || h <= 0 || (w & 1) || (h & 1)) Die(@"--size WxH (even) is required", nil);
    int ow = (int)lroundf(w * scale), oh = (int)lroundf(h * scale);
    if ((ow & 1) || (oh & 1)) Die([NSString stringWithFormat:@"output size %dx%d must be even; use another --scale", ow, oh], nil);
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

    Class C = [VTLowLatencySuperResolutionScalerConfiguration class];
    if (![C isSupported]) Die(@"VTLowLatencySuperResolutionScaler is not supported on this Mac", nil);
    NSArray<NSNumber *> *factors = [C supportedScaleFactorsForFrameWidth:w frameHeight:h];
    BOOL ok = NO;
    for (NSNumber *f in factors) if (fabsf(f.floatValue - scale) < 0.01) ok = YES;
    if (!ok) Die([NSString stringWithFormat:@"scale %.2g not supported for %dx%d (supported: %@)", scale, w, h,
                  [[factors valueForKey:@"stringValue"] componentsJoinedByString:@", "]], nil);
    if (check) { printf("%dx%d\n", ow, oh); return 0; }
    VTLowLatencySuperResolutionScalerConfiguration *cfg =
        [[VTLowLatencySuperResolutionScalerConfiguration alloc] initWithFrameWidth:w frameHeight:h scaleFactor:scale];
    VTFrameProcessor *proc = [VTFrameProcessor new];
    NSError *err = nil;
    if (![proc startSessionWithConfiguration:cfg error:&err]) Die(@"startSession failed", err);
    fprintf(gErr, "vt-upscale: %dx%d -> %dx%d (x%.2g, Apple low-latency super resolution)\n", w, h, ow, oh, scale);

    // Source frames are converted to a format the scaler accepts (if needed);
    // output frames come back in the scaler's format and are converted to YUV.
    OSType srcFmt = cfg.frameSupportedPixelFormats.firstObject.unsignedIntValue;
    for (NSNumber *f in cfg.frameSupportedPixelFormats) if (f.unsignedIntValue == yuvFmt) srcFmt = yuvFmt;
    BOOL convertIn = srcFmt != yuvFmt;
    CVPixelBufferPoolRef yuvPool = MakePool(nil, w, h, yuvFmt);
    CVPixelBufferPoolRef srcPool = MakePool(cfg.sourcePixelBufferAttributes, w, h, srcFmt);
    CVPixelBufferPoolRef dstPool = MakePool(cfg.destinationPixelBufferAttributes, ow, oh, srcFmt);
    CVPixelBufferPoolRef outPool = MakePool(nil, ow, oh, yuvFmt);
    BOOL convertOut = YES;
    {
      CVPixelBufferRef t = NewBuf(dstPool, tags);
      convertOut = CVPixelBufferGetPixelFormatType(t) != yuvFmt;
      CVPixelBufferRelease(t);
    }
    VTPixelTransferSessionRef xferIn, xferOut;
    VTPixelTransferSessionCreate(NULL, &xferIn);
    VTPixelTransferSessionCreate(NULL, &xferOut);

    dispatch_queue_t writerQ = dispatch_queue_create("vt-upscale.writer", DISPATCH_QUEUE_SERIAL);
    dispatch_semaphore_t slots = dispatch_semaphore_create(3);
    NSDate *t0 = [NSDate date];
    int64_t n = 0;
    CVPixelBufferRef benchSrc = NULL;
    if (bench) { benchSrc = NewBuf(convertIn ? yuvPool : srcPool, tags); }
    for (;; n++) {
      if (bench && n >= bench) break;
      // Read straight into the scaler's (padded) buffers when the format matches.
      CVPixelBufferRef yuv = benchSrc ? CVPixelBufferRetain(benchSrc) : NewBuf(convertIn ? yuvPool : srcPool, tags);
      if (!benchSrc && !ReadFrame(yuv, w, h, bps)) { CVPixelBufferRelease(yuv); break; }
      CVPixelBufferRef src = yuv;
      if (convertIn) { src = NewBuf(srcPool, tags); VTPixelTransferSessionTransferImage(xferIn, yuv, src); CVPixelBufferRelease(yuv); }
      CVPixelBufferRef dst = NewBuf(dstPool, tags);
      CMTime pts = CMTimeMake(n, 30);
      VTLowLatencySuperResolutionScalerParameters *p = [[VTLowLatencySuperResolutionScalerParameters alloc]
          initWithSourceFrame:[[VTFrameProcessorFrame alloc] initWithBuffer:src presentationTimeStamp:pts]
             destinationFrame:[[VTFrameProcessorFrame alloc] initWithBuffer:dst presentationTimeStamp:pts]];
      dispatch_semaphore_wait(slots, DISPATCH_TIME_FOREVER);
      dispatch_semaphore_t done = dispatch_semaphore_create(0);
      [proc processWithParameters:p completionHandler:^(id<VTFrameProcessorParameters> pp, NSError *e) {
        if (e) Die(@"upscale failed", e);
        dispatch_semaphore_signal(done);
      }];
      CVPixelBufferRelease(src);
      BOOL quiet = bench > 0;
      dispatch_async(writerQ, ^{
        dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
        if (!quiet) {
          if (convertOut) {
            CVPixelBufferRef o = NewBuf(outPool, tags);
            VTPixelTransferSessionTransferImage(xferOut, dst, o);
            WriteFrame(o, ow, oh, bps);
            CVPixelBufferRelease(o);
          } else {
            WriteFrame(dst, ow, oh, bps);
          }
        }
        CVPixelBufferRelease(dst);
        dispatch_semaphore_signal(slots);
      });
      if (!bench && n && n % 600 == 0) {
        double el = -[t0 timeIntervalSinceNow];
        fprintf(gErr, "vt-upscale: %lld frames, %.1f fps\n", n, n / el);
      }
    }
    dispatch_sync(writerQ, ^{});
    double el = -[t0 timeIntervalSinceNow];
    fprintf(gErr, "vt-upscale: done. %lld frames in %.2fs (%.1f fps, %.1f ms/frame)%s%s\n", n, el, n / el, el * 1000 / MAX(n, 1),
            convertIn ? " [input converted]" : "", convertOut ? " [output converted]" : "");
    if (benchSrc) CVPixelBufferRelease(benchSrc);
    [proc endSession];
  }
  return 0;
}
