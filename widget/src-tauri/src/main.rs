#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    process::Command,
    sync::Mutex,
    thread,
    time::Duration,
};

use serde_json::{json, Value};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, WebviewWindow, WindowEvent,
};

const PANEL_WIDTH: f64 = 348.0;
const TAB_WIDTH: f64 = 32.0;
/// Space between the panel and the edge of the screen.
const MARGIN: f64 = 12.0;
/// Long enough for a VS Code window to reload.
const EXIT_AFTER_SECONDS: u32 = 15;

/// Connections that have sent the token, by connection number.
#[derive(Default)]
struct Clients(Mutex<HashMap<u64, Client>>);

struct Client {
    stream: TcpStream,
    /// Whether the widget must stay open for it.
    holds: bool,
}

/// What the page last asked for, so it can be reapplied when the display scale changes.
#[derive(Default)]
struct View(Mutex<Option<(bool, f64, bool)>>);

/// Starts listening. The page calls this once it can receive messages.
#[tauri::command]
fn ready(app: AppHandle) -> Result<(), String> {
    listen(app).map_err(|e| e.to_string())
}

fn listen(app: AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let listener = TcpListener::bind("127.0.0.1:0")?;

    // Under %LOCALAPPDATA%, which other users cannot read.
    let dir = app.path().app_local_data_dir()?;
    fs::create_dir_all(&dir)?;
    let endpoint = json!({
        "port": listener.local_addr()?.port(),
        "token": token,
        "process": std::process::id(),
        "version": app.package_info().version.to_string(),
    });
    let temporary = dir.join("endpoint.json.tmp");
    fs::write(&temporary, endpoint.to_string())?;
    fs::rename(&temporary, dir.join("endpoint.json"))?;

    start_local_reporter(&app, listener.local_addr()?.port(), &token);
    thread::spawn(move || {
        for (number, stream) in listener.incoming().flatten().enumerate() {
            let (app, token) = (app.clone(), token.clone());
            thread::spawn(move || {
                let _ = serve(&app, number as u64, stream, &token);
                if app.state::<Clients>().0.lock().unwrap().remove(&(number as u64)).is_some() {
                    let _ = app.emit("message", json!({ "type": "disconnected", "connection": number }));
                }
            });
        }
    });
    Ok(())
}

fn serve(app: &AppHandle, number: u64, stream: TcpStream, token: &str) -> std::io::Result<()> {
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut reader = BufReader::new(stream.try_clone()?);

    let mut hello = String::new();
    reader.by_ref().take(1024).read_line(&mut hello)?;
    let hello: Value = serde_json::from_str(&hello)?;
    if hello["type"] != "hello" || hello["token"] != token {
        return Ok(());
    }

    // On Windows a cloned socket keeps its own timeout, so clear it on the one being read.
    reader.get_ref().set_read_timeout(None)?;
    app.state::<Clients>().0.lock().unwrap().insert(number, Client { stream, holds: true });
    for line in reader.lines() {
        if let Ok(mut message @ Value::Object(_)) = serde_json::from_str(&line?) {
            if message["type"] == "hold" {
                if let Some(client) = app.state::<Clients>().0.lock().unwrap().get_mut(&number) {
                    client.holds = message["hold"] == true;
                }
                continue;
            }
            if message["type"] == "focused" {
                if let Some(handle) = native::foreground_of(message["process"].as_u64()) {
                    answer(app, number, json!({ "type": "window", "handle": handle }))?;
                }
                continue;
            }
            if message["type"] == "raise" {
                let name = message["name"].as_str().unwrap_or_default();
                if !native::raise(message["process"].as_u64(), message["handle"].as_u64(), name) {
                    answer(app, number, json!({ "type": "not raised" }))?;
                }
                continue;
            }
            message["connection"] = number.into();
            let _ = app.emit("message", message);
        }
    }
    Ok(())
}

fn answer(app: &AppHandle, number: u64, message: Value) -> std::io::Result<()> {
    match app.state::<Clients>().0.lock().unwrap().get_mut(&number) {
        Some(client) => client.stream.write_all(format!("{message}\n").as_bytes()),
        None => Ok(()),
    }
}

/// Reports the Claude sessions on this PC, so that they show up with no VS Code open.
fn start_local_reporter(app: &AppHandle, port: u16, token: &str) {
    let Some(script) = std::env::current_exe().ok().map(|exe| exe.with_file_name("standalone.js")) else {
        return;
    };
    let start = |node: &str| {
        let mut command = Command::new(node);
        command.arg(&script).arg(port.to_string()).env("AGENT_NOTIFIER_TOKEN", token).env("ELECTRON_RUN_AS_NODE", "1");
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
        command.spawn().is_ok()
    };
    // Without an installed Node.js, use the one inside VS Code. The local extension writes down where that is.
    if !start("node") {
        let file = app.path().home_dir().map(|home| home.join(".agent-notifier/widget.json"));
        let text = file.ok().and_then(|file| fs::read_to_string(file).ok()).unwrap_or_default();
        let paths: Value = serde_json::from_str(&text).unwrap_or_default();
        paths["node"].as_str().map(start);
    }
}

#[cfg(windows)]
mod native {
    use std::{collections::HashMap, ffi::c_void};

    /// INPUT with its mouse variant.
    #[repr(C)]
    struct MouseInput {
        kind: u32,
        x: i32,
        y: i32,
        data: u32,
        flags: u32,
        time: u32,
        extra: usize,
    }

    #[link(name = "user32")]
    extern "system" {
        fn AllowSetForegroundWindow(process: u32) -> i32;
        fn SendInput(count: u32, inputs: *const MouseInput, size: i32) -> u32;
        fn GetForegroundWindow() -> *mut c_void;
        fn SetForegroundWindow(window: *mut c_void) -> i32;
        fn GetWindowThreadProcessId(window: *mut c_void, process: *mut u32) -> u32;
        fn EnumWindows(each: extern "system" fn(*mut c_void, isize) -> i32, extra: isize) -> i32;
        fn IsWindowVisible(window: *mut c_void) -> i32;
        fn IsIconic(window: *mut c_void) -> i32;
        fn ShowWindow(window: *mut c_void, command: i32) -> i32;
        fn GetWindowTextW(window: *mut c_void, text: *mut u16, length: i32) -> i32;
    }

    /// Windows lets only the process with the latest input pass on the foreground. A click on the page goes
    /// to WebView2's process, so send an empty mouse event from this one first.
    pub fn let_others_come_forward() {
        let nothing = MouseInput { kind: 0, x: 0, y: 0, data: 0, flags: 0, time: 0, extra: 0 };
        unsafe {
            SendInput(1, &nothing, size_of::<MouseInput>() as i32);
            AllowSetForegroundWindow(u32::MAX);
        }
    }

    fn belongs_to(window: *mut c_void, process: Option<u64>) -> bool {
        let mut owner = 0;
        unsafe { GetWindowThreadProcessId(window, &mut owner) };
        owner != 0 && process == Some(owner.into())
    }

    /// The window in front, if it belongs to this process.
    pub fn foreground_of(process: Option<u64>) -> Option<u64> {
        let window = unsafe { GetForegroundWindow() };
        belongs_to(window, process).then_some(window as u64)
    }

    fn windows_of(process: Option<u64>) -> Vec<*mut c_void> {
        extern "system" fn add(window: *mut c_void, all: isize) -> i32 {
            unsafe { (*(all as *mut Vec<*mut c_void>)).push(window) };
            1
        }
        let mut all: Vec<*mut c_void> = Vec::new();
        unsafe { EnumWindows(add, &mut all as *mut _ as isize) };
        all.retain(|&window| belongs_to(window, process) && unsafe { IsWindowVisible(window) } != 0);
        all
    }

    /// The only window of this process with this folder in its title, as in `file - folder - Visual Studio Code`.
    fn find(process: Option<u64>, folder: &str) -> Option<*mut c_void> {
        let mut all = windows_of(process);
        all.retain(|&window| {
            let title = title(window);
            title.contains(&format!(" - {folder} - ")) || title.starts_with(&format!("{folder} - "))
        });
        if folder.is_empty() || all.len() != 1 { None } else { all.pop() }
    }

    pub fn raise(process: Option<u64>, handle: Option<u64>, folder: &str) -> bool {
        let known = handle.map(|h| h as *mut c_void).filter(|&window| belongs_to(window, process));
        let Some(window) = known.or_else(|| find(process, folder)) else {
            return false;
        };
        bring_forward(window)
    }

    fn bring_forward(window: *mut c_void) -> bool {
        let_others_come_forward();
        unsafe {
            if IsIconic(window) != 0 {
                ShowWindow(window, 9); // restore
            }
            SetForegroundWindow(window) != 0
        }
    }

    /// Raises the terminal window this process runs in, and selects its tab in Windows Terminal.
    /// VS Code's own terminals are left to the extension.
    pub fn raise_terminal(process: u32, name: &str) -> Option<()> {
        let processes = processes().ok()?;
        let mut id = process;
        let windows = loop {
            let (parent, program) = processes.get(&id)?;
            if ["code.exe", "code - insiders.exe", "cursor.exe", "explorer.exe"].contains(&program.as_str()) {
                return None;
            }
            // A classic console window counts as its shell's.
            let mut windows = windows_of(Some(id.into()));
            windows.retain(|&window| !title(window).is_empty());
            if !windows.is_empty() {
                break windows;
            }
            id = *parent;
        };
        let shown = windows.iter().find(|&&window| title(window).ends_with(name));
        let window = shown.or_else(|| windows.iter().find(|&&window| select_tab(window, name).is_ok()));
        bring_forward(*window.unwrap_or(&windows[0])).then_some(())
    }

    /// Every process with its parent and its program in lower case.
    fn processes() -> windows::core::Result<HashMap<u32, (u32, String)>> {
        use windows::Win32::{Foundation::CloseHandle, System::Diagnostics::ToolHelp::*};
        let mut all = HashMap::new();
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?;
            let mut more = Process32FirstW(snapshot, &mut entry);
            while more.is_ok() {
                let length = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
                let program = String::from_utf16_lossy(&entry.szExeFile[..length]).to_lowercase();
                // Process 0 is its own parent, so leave it out: a climb must end.
                if entry.th32ProcessID != 0 {
                    all.insert(entry.th32ProcessID, (entry.th32ParentProcessID, program));
                }
                more = Process32NextW(snapshot, &mut entry);
            }
            CloseHandle(snapshot)?;
        }
        Ok(all)
    }

    fn select_tab(window: *mut c_void, name: &str) -> windows::core::Result<()> {
        use windows::Win32::{Foundation::HWND, System::Com::*, System::Variant::VARIANT, UI::Accessibility::*};
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED); // fails harmlessly if already done
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
            let is_tab = automation
                .CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(UIA_TabItemControlTypeId.0))?;
            let tabs = automation.ElementFromHandle(HWND(window))?.FindAll(TreeScope_Descendants, &is_tab)?;
            for i in 0..tabs.Length()? {
                let tab = tabs.GetElement(i)?;
                if tab.CurrentName()?.to_string().ends_with(name) {
                    return tab
                        .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)?
                        .Select();
                }
            }
        }
        Err(windows::core::Error::empty())
    }

    /// Windows hides a new tray icon behind the ^ button. Show it, unless the user has chosen already.
    pub fn show_tray_icon() -> Option<()> {
        use std::{os::windows::process::CommandExt, process::Command};
        let reg = |args: &[&str]| {
            let output = Command::new("reg").args(args).creation_flags(0x0800_0000).output().ok()?;
            Some(String::from_utf8_lossy(&output.stdout).into_owned())
        };
        let exe = std::env::current_exe().ok()?;
        let name = exe.file_name()?.to_str()?;
        let found = reg(&["query", r"HKCU\Control Panel\NotifyIconSettings", "/s", "/f", name, "/d"])?;
        let mut key = "";
        for line in found.lines() {
            if line.starts_with("HKEY") {
                key = line.trim();
            } else if line.to_lowercase().ends_with(&exe.to_str()?.to_lowercase()) {
                if !reg(&["query", key])?.contains("IsPromoted") {
                    reg(&["add", key, "/v", "IsPromoted", "/t", "REG_DWORD", "/d", "1"])?;
                }
            }
        }
        Some(())
    }

    pub fn foreground_title() -> String {
        title(unsafe { GetForegroundWindow() })
    }

    fn title(window: *mut c_void) -> String {
        let mut text = [0u16; 512];
        let length = unsafe { GetWindowTextW(window, text.as_mut_ptr(), text.len() as i32) };
        String::from_utf16_lossy(&text[..length.max(0) as usize])
    }
}

#[cfg(not(windows))]
mod native {
    pub fn let_others_come_forward() {}
    pub fn foreground_of(_: Option<u64>) -> Option<u64> {
        None
    }
    pub fn raise(_: Option<u64>, _: Option<u64>, _: &str) -> bool {
        false
    }
    pub fn raise_terminal(_: u32, _: &str) -> Option<()> {
        None
    }
    pub fn show_tray_icon() -> Option<()> {
        None
    }
    pub fn foreground_title() -> String {
        String::new()
    }
}

/// Opens a thread in the Codex desktop app.
#[tauri::command]
fn open_codex_thread(id: String) {
    if id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        let _ = Command::new("explorer").arg(format!("codex://threads/{id}")).spawn();
    }
}

/// Opens a session of this PC that runs in a plain terminal.
#[tauri::command(async)]
fn raise_terminal(process: u32, name: String) {
    native::raise_terminal(process, &name);
}

#[tauri::command]
fn foreground_title() -> String {
    native::foreground_title()
}

/// Sends to every connection. False means nobody received it.
#[tauri::command]
fn send(message: Value, clients: State<Clients>) -> bool {
    if message["type"] == "reveal" {
        native::let_others_come_forward();
    }
    let line = format!("{message}\n");
    let mut clients = clients.0.lock().unwrap();
    clients.retain(|_, client| client.stream.write_all(line.as_bytes()).is_ok());
    !clients.is_empty()
}

/// Shows the cards or the edge tab. `height` is in CSS pixels.
#[tauri::command]
fn show(window: WebviewWindow, view: State<View>, tab: bool, height: f64, left: bool) -> tauri::Result<()> {
    *view.0.lock().unwrap() = Some((tab, height, left));
    place(&window, tab, height, left)?;
    window.show()
}

#[tauri::command]
fn hide(window: WebviewWindow) -> tauri::Result<()> {
    window.hide()
}

/// Puts the window against the edge of the primary monitor, centred vertically.
fn place(window: &WebviewWindow, tab: bool, height: f64, left: bool) -> tauri::Result<()> {
    let Some(monitor) = window.primary_monitor()? else {
        return Ok(());
    };
    let (area, scale) = (monitor.work_area(), monitor.scale_factor());
    let width = ((if tab { TAB_WIDTH } else { PANEL_WIDTH }) * scale).round() as u32;
    let height = ((height * scale).ceil() as u32).min(area.size.height * 4 / 5);
    let margin = if tab { 0 } else { (MARGIN * scale) as u32 };
    let x = if left { margin } else { area.size.width - width - margin };
    let y = (area.size.height - height) / 2;
    window.set_position(PhysicalPosition::new(
        area.position.x + x as i32,
        area.position.y + y as i32,
    ))?;
    window.set_size(PhysicalSize::new(width, height))
}

/// The page draws the icon, because it already has fonts and a canvas.
#[tauri::command]
fn set_tray(app: AppHandle, visible: bool, rgba: Vec<u8>, size: u32, tooltip: String) -> tauri::Result<()> {
    let tray = app.tray_by_id("tray").expect("created in setup");
    tray.set_icon(Some(Image::new_owned(rgba, size, size)))?;
    tray.set_tooltip(Some(tooltip))?;
    tray.set_visible(visible)
}

/// Exits once no VS Code window is connected and no local session runs, for a while.
fn exit_when_alone(app: AppHandle) {
    let mut alone = 0;
    while alone < EXIT_AFTER_SECONDS {
        thread::sleep(Duration::from_secs(1));
        alone = if app.state::<Clients>().0.lock().unwrap().values().any(|c| c.holds) { 0 } else { alone + 1 };
    }
    app.exit(0);
}

/// Two windows can start the widget at once. The copy that gets this lock stays.
fn lock(app: &AppHandle) -> Result<File, Box<dyn std::error::Error>> {
    let dir = app.path().app_local_data_dir()?;
    fs::create_dir_all(&dir)?;
    let file = File::create(dir.join("widget.lock"))?;
    file.try_lock()?;
    Ok(file)
}

fn main() {
    tauri::Builder::default()
        .manage(Clients::default())
        .manage(View::default())
        .invoke_handler(tauri::generate_handler![ready, foreground_title, open_codex_thread, raise_terminal, send, show, hide, set_tray])
        .setup(|app| {
            let Ok(lock) = lock(app.handle()) else {
                std::process::exit(0);
            };
            app.manage(lock);
            let handle = app.handle().clone();
            thread::spawn(move || exit_when_alone(handle));
            thread::spawn(|| {
                thread::sleep(Duration::from_secs(3)); // Windows lists the icon a moment after it appears
                native::show_tray_icon();
            });

            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            TrayIconBuilder::with_id("tray")
                .menu(&Menu::with_items(app, &[&quit])?)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, _| {
                    // Tells the extensions not to start it again.
                    send(json!({ "type": "quit" }), app.state());
                    app.exit(0);
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let _ = tray.app_handle().emit("open", ());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::ScaleFactorChanged { .. } = event {
                let view = *window.state::<View>().0.lock().unwrap();
                if let (Some((tab, height, left)), Some(window)) =
                    (view, window.get_webview_window(window.label()))
                {
                    let _ = place(&window, tab, height, left);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("could not start the widget")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Ok(dir) = app.path().app_local_data_dir() {
                    let _ = fs::remove_file(dir.join("endpoint.json"));
                }
            }
        });
}
