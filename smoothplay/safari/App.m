// "<Name> for Safari": container app for a Safari web extension. Opening it
// registers the extension and shows Safari's Extensions settings.
#import <Foundation/Foundation.h>
#import <SafariServices/SafariServices.h>
#ifndef EXT_ID
#define EXT_ID @"local.smoothplay.safari.extension"
#endif

int main(void) {
  @autoreleasepool {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [SFSafariApplication showPreferencesForExtensionWithIdentifier:EXT_ID
                                                 completionHandler:^(NSError *error) {
      if (error) fprintf(stderr, "SmoothPlay: could not open Safari settings: %s\n", error.localizedDescription.UTF8String);
      dispatch_semaphore_signal(done);
    }];
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC));
  }
  return 0;
}
