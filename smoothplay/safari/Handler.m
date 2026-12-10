// Safari web extension principal class. SmoothPlay needs no native messaging,
// so requests are simply completed.
#import <Foundation/Foundation.h>
#import <SafariServices/SafariServices.h>

@interface SafariWebExtensionHandler : NSObject <NSExtensionRequestHandling>
@end

@implementation SafariWebExtensionHandler
- (void)beginRequestWithExtensionContext:(NSExtensionContext *)context {
  NSExtensionItem *reply = [NSExtensionItem new];
  reply.userInfo = @{ SFExtensionMessageKey: @{ @"ok": @YES } };
  [context completeRequestReturningItems:@[ reply ] completionHandler:nil];
}
@end
