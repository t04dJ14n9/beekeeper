//! Tells of new cards through the notifications of Windows. A program that has no installer package first enters a name
//! for itself in the registry, and a COM class that Windows calls when the user clicks a notification.
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    path::Path,
    sync::Arc,
    thread,
};

use tauri::{AppHandle, Emitter, Manager};
use windows::{
    core::{h, implement, IUnknown, Interface, Ref, Result, BOOL, GUID, HSTRING, PCWSTR},
    Data::Xml::Dom::XmlDocument,
    Win32::{Foundation::CLASS_E_NOAGGREGATION, System::Com::*, UI::Notifications::*},
    UI::Notifications::*,
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

// The tests have names of their own, since they may run where Beekeeper is installed.
const APP: &str = if cfg!(test) { "t04dj14n9.beekeeper-test" } else { "t04dj14n9.beekeeper" };
const CLICKS: GUID = GUID::from_u128(if cfg!(test) { 0x7c1f0d52_3b1e_4d0a_9a86_5e2f4b7d9c32 } else { 0x7c1f0d52_3b1e_4d0a_9a86_5e2f4b7d9c31 });
const GROUP: &str = "cards";

type OnClick = Arc<dyn Fn(String) + Send + Sync>;

#[implement(INotificationActivationCallback)]
struct Clicks(OnClick);

impl INotificationActivationCallback_Impl for Clicks_Impl {
    fn Activate(&self, _: &PCWSTR, key: &PCWSTR, _: *const NOTIFICATION_USER_INPUT_DATA, _: u32) -> Result<()> {
        (self.0)(unsafe { key.to_string() }?);
        Ok(())
    }
}

#[implement(IClassFactory)]
struct Factory(OnClick);

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(&self, outer: Ref<IUnknown>, wanted: *const GUID, object: *mut *mut core::ffi::c_void) -> Result<()> {
        if outer.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let clicks: IUnknown = Clicks(self.0.clone()).into();
        unsafe { clicks.query(wanted, object).ok() }
    }

    fn LockServer(&self, _: BOOL) -> Result<()> {
        Ok(())
    }
}

pub fn start(app: &AppHandle) {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = register(&dir); // without it `notify` fails, and the cards open
    }
    clear(); // what a widget that crashed has left
    let app = app.clone();
    listen(Arc::new(move |key| drop(app.emit("notification", key))));
}

fn register(dir: &Path) -> std::io::Result<()> {
    let icon = dir.join("icon.png");
    fs::write(&icon, include_bytes!("../icons/icon.png"))?;
    let create = |path: String| Ok::<_, std::io::Error>(RegKey::predef(HKEY_CURRENT_USER).create_subkey(format!(r"Software\Classes\{path}"))?.0);
    let app = create(format!(r"AppUserModelId\{APP}"))?;
    app.set_value("DisplayName", &"Beekeeper")?;
    app.set_value("IconUri", &icon.as_os_str())?;
    app.set_value("CustomActivator", &format!("{{{CLICKS:?}}}"))?;
    // For a click after the widget has crashed.
    create(format!(r"CLSID\{{{CLICKS:?}}}\LocalServer32"))?.set_value("", &format!("\"{}\" --on-demand", std::env::current_exe()?.display()))
}

/// Windows calls on threads of its own, for as long as this one stays.
fn listen(on_click: OnClick) {
    thread::spawn(move || unsafe {
        let factory: IClassFactory = Factory(on_click).into();
        let ready = CoInitializeEx(None, COINIT_MULTITHREADED).ok();
        if ready.and_then(|()| CoRegisterClassObject(&CLICKS, &factory, CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE)).is_ok() {
            loop {
                thread::park();
            }
        }
    });
}

pub fn clear() {
    let _ = ToastNotificationManager::History().and_then(|history| history.ClearWithId(&APP.into()));
}

/// False if Windows does not show it, because the user has turned these notifications off. The cards then open instead.
#[tauri::command(async)]
pub fn notify(key: &str, title: &str, subtitle: &str, body: &str) -> bool {
    send(key, [title, subtitle, body]).unwrap_or(false)
}

fn send(key: &str, texts: [&str; 3]) -> Result<bool> {
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&APP.into())?;
    // Windows knows of no setting before the first notification.
    if notifier.Setting().is_ok_and(|setting| setting != NotificationSetting::Enabled) {
        return Ok(false);
    }
    let xml = XmlDocument::new()?;
    xml.LoadXml(h!("<toast><visual><binding template='ToastGeneric'><text/><text/><text/></binding></visual><audio silent='true'/></toast>"))?;
    xml.DocumentElement()?.SetAttribute(h!("launch"), &key.into())?;
    let nodes = xml.GetElementsByTagName(h!("text"))?;
    for (i, text) in (0..).zip(texts) {
        // XML has no way to write other control characters.
        nodes.Item(i)?.SetInnerText(&HSTRING::from(text.replace(|c: char| c.is_control() && c != '\n', " ")))?;
    }
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    toast.SetTag(&tag(key))?;
    toast.SetGroup(&GROUP.into())?;
    notifier.Show(&toast)?;
    Ok(true)
}

/// Takes back the notification of a card that is settled.
#[tauri::command(async)]
pub fn unnotify(key: &str) {
    let _ = ToastNotificationManager::History().and_then(|history| history.RemoveGroupedTagWithId(&tag(key), &GROUP.into(), &APP.into()));
}

/// Windows takes at most 64 characters, and a key can be longer.
fn tag(key: &str) -> HSTRING {
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    format!("{:016x}", hasher.finish()).into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn a_click_brings_back_the_key() {
        let (sender, clicked) = mpsc::channel();
        listen(Arc::new(move |key| sender.send(key).unwrap()));
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok().unwrap() };
        // As Windows does it.
        let clicks: INotificationActivationCallback = (0..50)
            .find_map(|_| {
                thread::sleep(Duration::from_millis(100));
                unsafe { CoCreateInstance(&CLICKS, None, CLSCTX_LOCAL_SERVER) }.ok()
            })
            .expect("the class is not registered");
        let key = HSTRING::from(r#"["host","1"]"#);
        unsafe { clicks.Activate(&HSTRING::from(APP), &key, &[]).unwrap() };
        assert_eq!(clicked.recv_timeout(Duration::from_secs(5)).unwrap(), key.to_string());
    }

    #[test]
    fn a_notification_stays_until_its_card_is_settled() {
        struct Registered;
        impl Drop for Registered {
            fn drop(&mut self) {
                for key in [format!(r"AppUserModelId\{APP}"), format!(r"CLSID\{{{CLICKS:?}}}")] {
                    let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(format!(r"Software\Classes\{key}"));
                }
            }
        }
        let _registered = Registered;
        register(&std::env::temp_dir()).unwrap();
        let held = || -> Vec<String> {
            thread::sleep(Duration::from_secs(1));
            let all = ToastNotificationManager::History().unwrap().GetHistoryWithId(&APP.into()).unwrap();
            all.into_iter().map(|toast| toast.Content().unwrap().GetXml().unwrap().to_string()).collect()
        };
        clear();
        assert!(send(r#"["host","1"]"#, ["Fix <b>it</b> & go", "demo · host", "Allow Bash? echo \u{1b}[1m\nnext"]).unwrap());
        assert!(send(r#"["host","2"]"#, ["Other", "demo · host", "Done"]).unwrap());
        let shown = held();
        assert_eq!(shown.len(), 2, "{shown:?}");
        assert!(shown.iter().any(|xml| xml.contains("Fix &lt;b&gt;it&lt;/b&gt; &amp; go")), "{shown:?}");
        unnotify(r#"["host","1"]"#);
        let left = held();
        assert!(left.len() == 1 && left[0].contains("Other"), "{left:?}");
        clear();
        assert!(held().is_empty());
    }
}
