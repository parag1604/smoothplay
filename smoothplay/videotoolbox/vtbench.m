// vtbench: probe and benchmark Apple's VideoToolbox frame interpolation.
//
//   vtbench info [w h]
//   vtbench interp <frame0.png> <frame2.png> <out.png> <frc|frcq|ll> [phase]
//   vtbench speed  <frameA.png> <frameB.png> <frc|frcq|ll> [phasesPerCall] [iters]
//
// frc  = VTFrameRateConversion, normal quality prioritization
// frcq = VTFrameRateConversion, quality prioritization
// ll   = VTLowLatencyFrameInterpolation (macOS 26+)
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <CoreGraphics/CoreGraphics.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

static NSString *FourCC(OSType t) {
  char c[5] = {(char)(t >> 24), (char)(t >> 16), (char)(t >> 8), (char)t, 0};
  return [NSString stringWithUTF8String:c];
}

static void Die(NSString *msg, NSError *err) {
  fprintf(stderr, "error: %s %s\n", msg.UTF8String, err ? err.description.UTF8String : "");
  exit(1);
}

static id<VTFrameProcessorConfiguration> MakeConfig(NSString *mode, int w, int h, int phases) {
  if ([mode isEqualToString:@"ll"]) {
    if (@available(macOS 26.0, *)) {
      return [[VTLowLatencyFrameInterpolationConfiguration alloc] initWithFrameWidth:w frameHeight:h numberOfInterpolatedFrames:phases];
    }
    Die(@"low-latency interpolation needs macOS 26", nil);
  }
  VTFrameRateConversionConfigurationQualityPrioritization q = [mode isEqualToString:@"frcq"]
      ? VTFrameRateConversionConfigurationQualityPrioritizationQuality
      : VTFrameRateConversionConfigurationQualityPrioritizationNormal;
  return [[VTFrameRateConversionConfiguration alloc] initWithFrameWidth:w frameHeight:h usePrecomputedFlow:NO
                                                  qualityPrioritization:q
                                                               revision:VTFrameRateConversionConfiguration.defaultRevision];
}

static CVPixelBufferPoolRef MakePool(NSDictionary *attrs, int w, int h) {
  NSMutableDictionary *a = [attrs mutableCopy];
  a[(id)kCVPixelBufferWidthKey] = @(w);
  a[(id)kCVPixelBufferHeightKey] = @(h);
  if (!a[(id)kCVPixelBufferIOSurfacePropertiesKey]) a[(id)kCVPixelBufferIOSurfacePropertiesKey] = @{};
  CVPixelBufferPoolRef pool = NULL;
  CVReturn r = CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)a, &pool);
  if (r != kCVReturnSuccess) Die([NSString stringWithFormat:@"pool create failed %d attrs=%@", r, a], nil);
  return pool;
}

static void Tag709(CVPixelBufferRef pb) {
  CVBufferSetAttachment(pb, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(pb, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
}

static CVPixelBufferRef LoadPNG(NSString *path, int *w, int *h) {
  CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:path], NULL);
  if (!src) Die([@"cannot read " stringByAppendingString:path], nil);
  CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, NULL);
  *w = (int)CGImageGetWidth(img);
  *h = (int)CGImageGetHeight(img);
  CVPixelBufferRef pb = NULL;
  NSDictionary *a = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
  CVPixelBufferCreate(NULL, *w, *h, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)a, &pb);
  CVPixelBufferLockBaseAddress(pb, 0);
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceITUR_709);
  CGContextRef ctx = CGBitmapContextCreate(CVPixelBufferGetBaseAddress(pb), *w, *h, 8, CVPixelBufferGetBytesPerRow(pb), cs,
                                           kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
  CGContextDrawImage(ctx, CGRectMake(0, 0, *w, *h), img);
  CGContextRelease(ctx);
  CGColorSpaceRelease(cs);
  CVPixelBufferUnlockBaseAddress(pb, 0);
  CGImageRelease(img);
  CFRelease(src);
  Tag709(pb);
  return pb;
}

static void SavePNG(CVPixelBufferRef bgra, NSString *path) {
  CVPixelBufferLockBaseAddress(bgra, kCVPixelBufferLock_ReadOnly);
  int w = (int)CVPixelBufferGetWidth(bgra), h = (int)CVPixelBufferGetHeight(bgra);
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceITUR_709);
  CGContextRef ctx = CGBitmapContextCreate(CVPixelBufferGetBaseAddress(bgra), w, h, 8, CVPixelBufferGetBytesPerRow(bgra), cs,
                                           kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
  CGImageRef img = CGBitmapContextCreateImage(ctx);
  CGImageDestinationRef dst = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:path],
                                                              (__bridge CFStringRef)UTTypePNG.identifier, 1, NULL);
  CGImageDestinationAddImage(dst, img, NULL);
  if (!CGImageDestinationFinalize(dst)) Die(@"png write failed", nil);
  CFRelease(dst);
  CGImageRelease(img);
  CGContextRelease(ctx);
  CGColorSpaceRelease(cs);
  CVPixelBufferUnlockBaseAddress(bgra, kCVPixelBufferLock_ReadOnly);
}

static CVPixelBufferRef Transfer(VTPixelTransferSessionRef s, CVPixelBufferRef in, CVPixelBufferPoolRef pool) {
  CVPixelBufferRef out = NULL;
  CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &out);
  Tag709(out);
  OSStatus st = VTPixelTransferSessionTransferImage(s, in, out);
  if (st) Die([NSString stringWithFormat:@"pixel transfer failed %d", (int)st], nil);
  return out;
}

static NSArray<NSNumber *> *Phases(int n, float single) {
  if (n == 1) return @[@(single)];
  NSMutableArray *a = [NSMutableArray array];
  for (int i = 1; i <= n; i++) [a addObject:@((float)i / (n + 1))];
  return a;
}

// Runs one interpolation call. prev/next are source-format buffers.
static void RunOnce(VTFrameProcessor *proc, NSString *mode, CVPixelBufferRef prev, CVPixelBufferRef next,
                    NSArray<NSNumber *> *phases, NSArray<VTFrameProcessorFrame *> *dsts, int64_t idx) {
  VTFrameProcessorFrame *f0 = [[VTFrameProcessorFrame alloc] initWithBuffer:prev presentationTimeStamp:CMTimeMake(idx * 1001, 24000)];
  VTFrameProcessorFrame *f1 = [[VTFrameProcessorFrame alloc] initWithBuffer:next presentationTimeStamp:CMTimeMake((idx + 1) * 1001, 24000)];
  id<VTFrameProcessorParameters> params;
  if ([mode isEqualToString:@"ll"]) {
    if (@available(macOS 26.0, *)) {
      params = [[VTLowLatencyFrameInterpolationParameters alloc] initWithSourceFrame:f1 previousFrame:f0
                                                                  interpolationPhase:phases destinationFrames:dsts];
    }
  } else {
    params = [[VTFrameRateConversionParameters alloc] initWithSourceFrame:f0 nextFrame:f1 opticalFlow:nil
                                                       interpolationPhase:phases
                                                           submissionMode:VTFrameRateConversionParametersSubmissionModeSequential
                                                        destinationFrames:dsts];
  }
  if (!params) Die(@"could not create parameters", nil);
  NSError *err = nil;
  if (![proc processWithParameters:params error:&err]) Die(@"process failed", err);
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 2) { fprintf(stderr, "usage: see header\n"); return 2; }
    NSString *cmd = @(argv[1]);

    if ([cmd isEqualToString:@"info"]) {
      int w = argc > 3 ? atoi(argv[2]) : 1920, h = argc > 3 ? atoi(argv[3]) : 1080;
      printf("FRC supported: %d\n", VTFrameRateConversionConfiguration.isSupported);
      for (NSString *m in @[@"frc", @"frcq", @"ll"]) {
        if ([m isEqualToString:@"ll"]) {
          if (@available(macOS 26.0, *)) printf("LowLatency supported: %d\n", VTLowLatencyFrameInterpolationConfiguration.isSupported);
        }
        id cfg = MakeConfig(m, w, h, 2);
        if (!cfg) { printf("%s: config nil at %dx%d\n", m.UTF8String, w, h); continue; }
        NSMutableArray *fmts = [NSMutableArray array];
        for (NSNumber *n in [cfg frameSupportedPixelFormats]) [fmts addObject:FourCC(n.unsignedIntValue)];
        printf("%s %dx%d formats: %s\n  src attrs: %s\n", m.UTF8String, w, h, [fmts componentsJoinedByString:@","].UTF8String,
               [[cfg sourcePixelBufferAttributes] description].UTF8String);
      }
      if (@available(macOS 27.0, *)) {
        printf("LL max dimension (scale 1): %ld, max pixels: %ld\n",
               (long)[VTLowLatencyFrameInterpolationConfiguration maximumDimensionForSpatialScaleFactor:1],
               (long)[VTLowLatencyFrameInterpolationConfiguration maximumPixelCountForSpatialScaleFactor:1]);
      }
      return 0;
    }

    BOOL isInterp = [cmd isEqualToString:@"interp"];
    if (!isInterp && ![cmd isEqualToString:@"speed"]) Die(@"unknown command", nil);
    int w, h, w2, h2;
    CVPixelBufferRef rgbA = LoadPNG(@(argv[2]), &w, &h);
    CVPixelBufferRef rgbB = LoadPNG(@(argv[3]), &w2, &h2);
    if (w != w2 || h != h2) Die(@"frame sizes differ", nil);
    NSString *mode = @(argv[isInterp ? 5 : 4]);
    int nPhases = isInterp ? 1 : (argc > 5 ? atoi(argv[5]) : 2);
    float phase = isInterp && argc > 6 ? atof(argv[6]) : 0.5f;
    int iters = (!isInterp && argc > 6) ? atoi(argv[6]) : 30;

    id cfg = MakeConfig(mode, w, h, nPhases);
    if (!cfg) Die(@"configuration not supported for this size/mode", nil);
    VTFrameProcessor *proc = [VTFrameProcessor new];
    NSError *err = nil;
    NSDate *t0 = [NSDate date];
    if (![proc startSessionWithConfiguration:cfg error:&err]) Die(@"startSession failed", err);
    double startMs = -[t0 timeIntervalSinceNow] * 1000;

    VTPixelTransferSessionRef xfer;
    VTPixelTransferSessionCreate(NULL, &xfer);
    CVPixelBufferPoolRef srcPool = MakePool([cfg sourcePixelBufferAttributes], w, h);
    CVPixelBufferPoolRef dstPool = MakePool([cfg destinationPixelBufferAttributes], w, h);
    CVPixelBufferRef a = Transfer(xfer, rgbA, srcPool), b = Transfer(xfer, rgbB, srcPool);
    NSArray *phases = Phases(nPhases, phase);
    NSMutableArray<VTFrameProcessorFrame *> *dsts = [NSMutableArray array];
    for (NSUInteger i = 0; i < phases.count; i++) {
      CVPixelBufferRef d = NULL;
      CVPixelBufferPoolCreatePixelBuffer(NULL, dstPool, &d);
      Tag709(d);
      [dsts addObject:[[VTFrameProcessorFrame alloc] initWithBuffer:d presentationTimeStamp:CMTimeMake(1001 * (i + 1), 24000 * (int)(phases.count + 1))]];
      CVPixelBufferRelease(d);
    }

    if (isInterp) {
      RunOnce(proc, mode, a, b, phases, dsts, 0);
      NSDictionary *bgraAttrs = @{(id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA)};
      CVPixelBufferPoolRef outPool = MakePool(bgraAttrs, w, h);
      SavePNG(Transfer(xfer, dsts[0].buffer, outPool), @(argv[4]));
      // Round-trip of frame 0 through the same colour conversions, as a reference.
      NSString *rt = [@(argv[4]) stringByReplacingOccurrencesOfString:@".png" withString:@"-roundtrip0.png"];
      SavePNG(Transfer(xfer, a, outPool), rt);
      printf("ok %s fmt=%s start=%.0fms\n", mode.UTF8String, FourCC(CVPixelBufferGetPixelFormatType(a)).UTF8String, startMs);
    } else {
      RunOnce(proc, mode, a, b, phases, dsts, 0); // warm-up
      int inflight = getenv("VT_INFLIGHT") ? atoi(getenv("VT_INFLIGHT")) : 1;
      if (inflight > 1) {
        // Async: keep `inflight` calls queued, each with its own destination buffers.
        NSMutableArray *dstSets = [NSMutableArray array];
        for (int k = 0; k < inflight; k++) {
          NSMutableArray *set = [NSMutableArray array];
          for (NSUInteger i = 0; i < phases.count; i++) {
            CVPixelBufferRef d = NULL; CVPixelBufferPoolCreatePixelBuffer(NULL, dstPool, &d);
            [set addObject:[[VTFrameProcessorFrame alloc] initWithBuffer:d presentationTimeStamp:CMTimeMake(1001 * (i + 1), 24000 * (int)(phases.count + 1))]];
            CVPixelBufferRelease(d);
          }
          [dstSets addObject:set];
        }
        dispatch_semaphore_t sem = dispatch_semaphore_create(inflight);
        dispatch_group_t group = dispatch_group_create();
        NSDate *t = [NSDate date];
        for (int i = 0; i < iters; i++) {
          dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
          VTFrameProcessorFrame *f0 = [[VTFrameProcessorFrame alloc] initWithBuffer:(i & 1) ? b : a presentationTimeStamp:CMTimeMake((i + 1) * 1001, 24000)];
          VTFrameProcessorFrame *f1 = [[VTFrameProcessorFrame alloc] initWithBuffer:(i & 1) ? a : b presentationTimeStamp:CMTimeMake((i + 2) * 1001, 24000)];
          id<VTFrameProcessorParameters> params;
          if ([mode isEqualToString:@"ll"]) {
            if (@available(macOS 26.0, *)) params = [[VTLowLatencyFrameInterpolationParameters alloc] initWithSourceFrame:f1 previousFrame:f0 interpolationPhase:phases destinationFrames:dstSets[i % inflight]];
          } else {
            params = [[VTFrameRateConversionParameters alloc] initWithSourceFrame:f0 nextFrame:f1 opticalFlow:nil interpolationPhase:phases
              submissionMode:VTFrameRateConversionParametersSubmissionModeSequential destinationFrames:dstSets[i % inflight]];
          }
          dispatch_group_enter(group);
          [proc processWithParameters:params completionHandler:^(id<VTFrameProcessorParameters> p, NSError *e) {
            if (e) fprintf(stderr, "async error: %s\n", e.description.UTF8String);
            dispatch_semaphore_signal(sem);
            dispatch_group_leave(group);
          }];
        }
        dispatch_group_wait(group, DISPATCH_TIME_FOREVER);
        double per = -[t timeIntervalSinceNow] * 1000 / iters;
        printf("%s %dx%d phases/call=%d inflight=%d  %.1f ms/call throughput => %.0f interpolated fps\n",
               mode.UTF8String, w, h, nPhases, inflight, per, nPhases * 1000.0 / per);
        [proc endSession];
        return 0;
      }
      NSMutableArray<NSNumber *> *ms = [NSMutableArray array];
      for (int i = 0; i < iters; i++) {
        NSDate *t = [NSDate date];
        RunOnce(proc, mode, (i & 1) ? b : a, (i & 1) ? a : b, phases, dsts, i + 1);
        [ms addObject:@(-[t timeIntervalSinceNow] * 1000)];
      }
      NSArray *sorted = [ms sortedArrayUsingSelector:@selector(compare:)];
      double med = [sorted[sorted.count / 2] doubleValue];
      double p90 = [sorted[(NSUInteger)(sorted.count * 0.9)] doubleValue];
      printf("%s %dx%d phases/call=%d  median %.1f ms/call  p90 %.1f ms  => %.0f interpolated fps (start %.0f ms)\n",
             mode.UTF8String, w, h, nPhases, med, p90, nPhases * 1000.0 / med, startMs);
    }
    [proc endSession];
  }
  return 0;
}
