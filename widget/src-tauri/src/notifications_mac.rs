//! Tells of new cards through the notification centre of a Mac. That serves only an app bundle, and ends any other
//! program that calls it, so without a bundle nothing is sent and the cards open by themselves.
use std::{ptr::NonNull, sync::mpsc, time::Duration};

use block2::{DynBlock, RcBlock};
use objc2::{
    define_class, msg_send,
    rc::Retained,
    runtime::{NSObject, NSObjectProtocol, ProtocolObject},
    AnyThread, DefinedClass,
};
use objc2_foundation::{NSArray, NSBundle, NSError, NSString};
use objc2_user_notifications::*;
use tauri::{AppHandle, Emitter};

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = AppHandle]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(&self, _: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &DynBlock<dyn Fn()>) {
            let key = response.notification().request().identifier().to_string();
            let _ = self.ivars().emit("notification", key);
            done.call(());
        }

        // Without this macOS shows none while the widget is the active app, as after a click on one.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn arrives(&self, _: &UNUserNotificationCenter, _: &UNNotification, show: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            show.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,));
        }
    }
);

fn center() -> Option<Retained<UNUserNotificationCenter>> {
    let bundled = NSBundle::mainBundle().bundlePath().to_string().ends_with(".app");
    bundled.then(UNUserNotificationCenter::currentNotificationCenter)
}

/// Asks the user once whether the widget may notify them.
pub fn start(app: &AppHandle) {
    let Some(center) = center() else { return };
    let delegate = Delegate::alloc().set_ivars(app.clone());
    let delegate: Retained<Delegate> = unsafe { msg_send![super(delegate), init] };
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    std::mem::forget(delegate); // the centre does not keep it
    clear(); // what a widget that crashed has left
    center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &RcBlock::new(|_, _| {}));
}

pub fn clear() {
    if let Some(center) = center() {
        center.removeAllDeliveredNotifications();
    }
}

/// False if macOS does not show it, because the user has not allowed it or not decided. The cards then open instead.
#[tauri::command(async)]
pub fn notify(key: &str, title: &str, subtitle: &str, body: &str) -> bool {
    const PATIENCE: Duration = Duration::from_secs(2);
    let Some(center) = center() else { return false };

    let (sender, status) = mpsc::channel();
    center.getNotificationSettingsWithCompletionHandler(&RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        let _ = sender.send(unsafe { settings.as_ref() }.authorizationStatus());
    }));
    if status.recv_timeout(PATIENCE) != Ok(UNAuthorizationStatus::Authorized) {
        return false;
    }

    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setSubtitle(&NSString::from_str(subtitle));
    content.setBody(&NSString::from_str(body));
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(key), &content, None);
    let (sender, sent) = mpsc::channel();
    let done = RcBlock::new(move |error: *mut NSError| {
        let _ = sender.send(error.is_null());
    });
    center.addNotificationRequest_withCompletionHandler(&request, Some(&done));
    sent.recv_timeout(PATIENCE).unwrap_or(false)
}

/// Takes back the notification of a card that is settled.
#[tauri::command(async)]
pub fn unnotify(key: &str) {
    if let Some(center) = center() {
        center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&[NSString::from_str(key)]));
    }
}
