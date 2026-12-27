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
    AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent,
};
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, LogicalSize};
#[cfg(not(target_os = "macos"))]
use tauri::{PhysicalPosition, PhysicalRect, PhysicalSize};

#[cfg_attr(windows, path = "notifications_windows.rs")]
#[cfg_attr(target_os = "macos", path = "notifications_mac.rs")]
mod notifications;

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
struct View(Mutex<Option<Panel>>);

#[derive(Clone, Copy)]
struct Panel {
    /// In CSS pixels.
    width: f64,
    height: f64,
    held: Option<Side>,
}

/// The side that stays where it is after the user has dragged the other one, in pixels, until the window hides.
#[derive(Clone, Copy)]
enum Side {
    Left(i32),
    Right(i32),
}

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

    start_local_reporter(listener.local_addr()?.port(), &token);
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
fn start_local_reporter(port: u16, token: &str) {
    // The extension brings its own copy, on a Mac beside the app bundle. The standalone widget has written one.
    let level = if cfg!(target_os = "macos") { 4 } else { 1 };
    let beside = std::env::current_exe().ok().and_then(|exe| Some(exe.ancestors().nth(level)?.join("standalone.js"))).filter(|file| file.exists());
    let Some(script) = beside.or_else(|| Some(standalone::folder()?.join("standalone.js"))) else {
        return;
    };
    run_node(|command| command.arg(&script).arg(port.to_string()).env("AGENT_NOTIFIER_TOKEN", token).spawn());
}

/// Tries an installed Node.js, then the one inside VS Code, which the local extension writes down.
fn run_node<T>(run: impl Fn(&mut Command) -> std::io::Result<T>) -> Option<T> {
    let text = standalone::folder().and_then(|dir| fs::read_to_string(dir.join("widget.json")).ok()).unwrap_or_default();
    let paths: Value = serde_json::from_str(&text).unwrap_or_default();
    let mut programs = vec!["node".to_string()];
    programs.extend(paths["node"].as_str().map(String::from));
    for (variable, folder) in [("LOCALAPPDATA", r"Programs\Microsoft VS Code"), ("ProgramFiles", "Microsoft VS Code")] {
        programs.extend(std::env::var(variable).ok().map(|root| format!(r"{root}\{folder}\Code.exe")));
    }
    programs.iter().find_map(|program| {
        let mut command = Command::new(program);
        command.env("ELECTRON_RUN_AS_NODE", "1");
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
        run(&mut command).ok()
    })
}

/// Running the program by hand, without any extension. It then stays in the tray and brings its own scripts.
mod standalone {
    use super::*;
    use tauri::menu::CheckMenuItem;

    const SCRIPTS: [(&str, &str); 4] = [
        ("core.js", include_str!("../../../extension-host/out/core.js")),
        ("hook.js", include_str!("../../../extension-host/out/hook.js")),
        ("install.js", include_str!("../../../extension-host/out/install.js")),
        ("standalone.js", include_str!("../../../extension-host/out/standalone.js")),
    ];

    /// The extension and the hooks start the widget only for as long as it is needed.
    pub fn is_on() -> bool {
        !std::env::args().any(|arg| arg == "--on-demand")
    }

    /// Where Node.js sees the home folder too.
    pub fn folder() -> Option<std::path::PathBuf> {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
        Some(std::path::Path::new(&home).join(".beekeeper"))
    }

    pub fn write_scripts() -> Option<()> {
        let folder = folder()?;
        fs::create_dir_all(&folder).ok()?;
        for (name, text) in SCRIPTS {
            fs::write(folder.join(name), text).ok()?;
        }
        Some(())
    }

    /// Runs install.js. The error is what to show the user.
    pub fn install(action: &str) -> Result<String, String> {
        let script = folder().ok_or("No home folder")?.join("install.js");
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let output = run_node(|command| command.arg(&script).arg(action).arg(&exe).output())
            .ok_or("Beekeeper needs Node.js or VS Code on this PC. Install one of them, then start Beekeeper again.")?;
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).trim().to_string();
        if output.status.success() { Ok(text(&output.stdout)) } else { Err(text(&output.stderr)) }
    }

    /// Offers to add the hooks if some agent lacks them.
    pub fn offer_hooks(asked_for: bool) {
        let missing = match install("check") {
            Ok(files) => files,
            Err(error) => return native::tell(&error),
        };
        if missing.is_empty() {
            if asked_for {
                native::tell("The hooks are already in place.");
            }
            return;
        }
        let question = format!(
            "Add Beekeeper's hooks to these files?\n\n{missing}\n\nYour other hooks stay, and a backup is saved next to each file. Without the hooks, Beekeeper lists your sessions but shows no cards."
        );
        if native::ask(&question) {
            native::tell(&install("add").unwrap_or_else(|error| error));
        }
    }

    pub fn add_menu_items(app: &AppHandle, menu: &Menu<tauri::Wry>) -> tauri::Result<()> {
        let login = CheckMenuItem::with_id(app, "login", "Start at login", true, native::starts_at_login(), None::<&str>)?;
        menu.insert_items(&[&MenuItem::with_id(app, "hooks", "Add hooks…", true, None::<&str>)?, &login], 0)
    }

    pub fn on_menu(id: &str) {
        let id = id.to_string();
        thread::spawn(move || match id.as_str() {
            "hooks" => offer_hooks(true),
            "login" => {
                native::set_start_at_login(!native::starts_at_login());
            }
            _ => {}
        });
    }
}

#[cfg(windows)]
mod native {
    use std::{collections::HashMap, ffi::c_void};
    use winreg::{enums::*, RegKey};

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const RUN_NAME: &str = "Beekeeper";

    /// INPUT with its mouse variant.
    #[repr(C)]
    struct MouseInput {
        kind: u32,
        padding: u32, // in C the variant holds a pointer, so it starts at 8. SendInput rejects any other size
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
        let nothing = MouseInput { kind: 0, padding: 0, x: 0, y: 0, data: 0, flags: 0, time: 0, extra: 0 };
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

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(owner: *mut c_void, text: *const u16, title: *const u16, kind: u32) -> i32;
    }

    fn message_box(text: &str, kind: u32) -> i32 {
        let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
        // 0x10000 brings it to the front.
        unsafe { MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide("Beekeeper").as_ptr(), kind | 0x1_0000) }
    }

    pub fn tell(text: &str) {
        message_box(text, 0x40); // an information icon and OK
    }

    pub fn ask(text: &str) -> bool {
        message_box(text, 0x24) == 6 // a question icon, Yes and No
    }

    /// Windows hides a new tray icon behind the ^ button. Show it, unless the user has chosen already.
    /// True if that moves it.
    pub fn show_tray_icon() -> Option<bool> {
        let mut moves = false;
        let settings = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Control Panel\NotifyIconSettings").ok()?;
        for icon in icons_of(&settings, std::env::current_exe().ok()?.to_str()?) {
            if icon.get_raw_value("IsPromoted").is_err() {
                icon.set_value("IsPromoted", &1u32).ok()?;
                moves = true;
            }
        }
        Some(moves)
    }

    /// The icons Windows lists for this program. Reads one short value of each: `reg query /s /f` also searches
    /// their pictures, and a single one of 13 MB kept it busy for over 90 minutes.
    pub(super) fn icons_of(settings: &RegKey, exe: &str) -> Vec<RegKey> {
        let icons = settings.enum_keys().flatten();
        icons
            .filter_map(|name| settings.open_subkey_with_flags(name, KEY_QUERY_VALUE | KEY_SET_VALUE).ok())
            .filter(|icon| {
                let path = icon.get_value::<String, _>("ExecutablePath");
                path.is_ok_and(|path| path.to_lowercase() == exe.to_lowercase())
            })
            .collect()
    }

    pub fn starts_at_login() -> bool {
        let run = RegKey::predef(HKEY_CURRENT_USER).open_subkey(RUN_KEY);
        run.is_ok_and(|run| run.get_raw_value(RUN_NAME).is_ok())
    }

    pub fn set_start_at_login(on: bool) -> Option<()> {
        let (run, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey_with_flags(RUN_KEY, KEY_SET_VALUE).ok()?;
        if on {
            let exe = std::env::current_exe().ok()?;
            run.set_value(RUN_NAME, &format!("\"{}\" --login", exe.display())).ok()
        } else {
            run.delete_value(RUN_NAME).ok()
        }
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
    use std::{collections::HashMap, process::Command};

    pub fn let_others_come_forward() {}
    pub fn foreground_of(_: Option<u64>) -> Option<u64> {
        None
    }
    pub fn raise(_: Option<u64>, _: Option<u64>, _: &str) -> bool {
        false
    }
    /// Selects the tab of Terminal with this tty and brings its window forward.
    const SELECT_TAB: &str = r#"on run {wanted}
        tell application "Terminal"
            repeat with w in windows
                repeat with t in tabs of w
                    if tty of t is wanted then
                        set selected of t to true
                        set miniaturized of w to false
                        set index of w to 1
                        activate
                        return
                    end if
                end repeat
            end repeat
        end tell
        error "not found"
    end run"#;

    /// Brings forward the Mac app whose terminal this process runs in, and in Terminal its tab. For that macOS asks the
    /// user once. If they decline, only the app comes forward. VS Code's own terminals are left to the extension.
    pub fn raise_terminal(process: u32, _: &str) -> Option<()> {
        let output = Command::new("ps").args(["-axo", "pid=,ppid=,comm="]).output().ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        let processes: HashMap<u32, (u32, &str)> = text
            .lines()
            .filter_map(|line| {
                let (id, rest) = line.trim_start().split_once(' ')?;
                let (parent, program) = rest.trim_start().split_once(' ')?;
                Some((id.parse().ok()?, (parent.parse().ok()?, program)))
            })
            .collect();
        let mut id = process;
        let app = loop {
            let (parent, program) = processes.get(&id)?;
            // The outermost app: VS Code's helpers are apps inside it.
            if let Some((app, _)) = program.split_once(".app/Contents/") {
                break format!("{app}.app");
            }
            id = *parent;
        };
        if ["Visual Studio Code.app", "Visual Studio Code - Insiders.app", "Cursor.app"].iter().any(|name| app.ends_with(name)) {
            return None;
        }
        let succeeds = |command: &mut Command| command.output().is_ok_and(|output| output.status.success());
        if app.ends_with("/Terminal.app") {
            let output = Command::new("ps").args(["-o", "tty=", "-p", &process.to_string()]).output().ok()?;
            let tty = format!("/dev/{}", String::from_utf8_lossy(&output.stdout).trim());
            if succeeds(Command::new("osascript").args(["-e", SELECT_TAB, &tty])) {
                return Some(());
            }
        }
        succeeds(Command::new("open").arg(app)).then_some(())
    }
    pub fn show_tray_icon() -> Option<bool> {
        None
    }
    pub fn starts_at_login() -> bool {
        false
    }
    pub fn set_start_at_login(_: bool) -> Option<()> {
        None
    }
    pub fn tell(_: &str) {}
    pub fn ask(_: &str) -> bool {
        false
    }
    pub fn foreground_title() -> String {
        String::new()
    }
}

/// Opens a thread in the Codex desktop app.
#[tauri::command]
fn open_codex_thread(id: String) {
    if id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        let _ = Command::new(if cfg!(target_os = "macos") { "open" } else { "explorer" }).arg(format!("codex://threads/{id}")).spawn();
    }
}

/// Opens a session of this PC that runs in a plain terminal. False if it runs in none.
#[tauri::command(async)]
fn raise_terminal(process: u32, name: String) -> bool {
    native::raise_terminal(process, &name).is_some()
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

/// Sends to one connection.
#[tauri::command]
fn send_to(app: AppHandle, connection: u64, message: Value) {
    let _ = answer(&app, connection, message);
}

/// Shows the cards, and returns how far from the left, and whether they hang below the icon. `side` is the one that the
/// user is dragging.
#[tauri::command]
fn show(window: WebviewWindow, view: State<View>, width: f64, height: f64, side: Option<&str>) -> tauri::Result<(i32, bool)> {
    let left = window.outer_position()?.x;
    let held = match side {
        Some("left") => Some(Side::Right(left + window.outer_size()?.width as i32)),
        Some(_) => Some(Side::Left(left)),
        None => view.0.lock().unwrap().and_then(|panel| panel.held),
    };
    let panel = Panel { width, height, held };
    *view.0.lock().unwrap() = Some(panel);
    let placed = place(&window, panel)?;
    window.show()?;
    Ok(placed)
}

#[tauri::command]
fn hide(window: WebviewWindow, view: State<View>) -> tauri::Result<()> {
    if let Some(panel) = view.0.lock().unwrap().as_mut() {
        panel.held = None;
    }
    window.hide()
}

/// Shows the window over full-screen apps too, and lets a click on it leave the focus where it is. Only panels can do
/// the second officially, and Tauri makes none. Without that undocumented call a click takes the focus.
#[cfg(target_os = "macos")]
fn behave_like_a_panel(window: &WebviewWindow) -> tauri::Result<()> {
    use objc2::{msg_send, runtime::AnyObject, sel};
    let window: *mut AnyObject = window.ns_window()?.cast();
    const FULL_SCREEN_AUXILIARY: usize = 1 << 8; // of NSWindowCollectionBehavior
    unsafe {
        let behavior: usize = msg_send![window, collectionBehavior];
        let _: () = msg_send![window, setCollectionBehavior: behavior | FULL_SCREEN_AUXILIARY];
        if msg_send![window, respondsToSelector: sel!(_setPreventsActivation:)] {
            let _: () = msg_send![window, _setPreventsActivation: true];
        }
    }
    Ok(())
}

/// Where the menu bar icon is, in points.
#[cfg(target_os = "macos")]
fn icon_area(app: &AppHandle) -> Option<(LogicalPosition<f64>, LogicalSize<f64>)> {
    let tray = app.tray_by_id("tray")?;
    let rect = tray.rect().ok()??;
    // The rectangle is scaled like the monitor the icon is on, so take that out again.
    let scale = tray.with_inner_tray_icon(|tray| unsafe {
        use objc2::{msg_send, runtime::AnyObject};
        let button: *mut AnyObject = msg_send![&*tray.ns_status_item()?, button];
        let window: *mut AnyObject = msg_send![button, window];
        Some(msg_send![window, backingScaleFactor])
    });
    let scale: f64 = scale.ok()??;
    Some((rect.position.to_logical(scale), rect.size.to_logical(scale)))
}

/// Hangs the window from the menu bar icon, on the screen in use.
#[cfg(target_os = "macos")]
fn place(window: &WebviewWindow, panel: Panel) -> tauri::Result<(i32, bool)> {
    const GAP: f64 = 6.0;
    /// Space between the panel and the edge of the screen.
    const MARGIN: f64 = 12.0;
    // The right end of the icon: the left one moves with the number beside it.
    let icon = icon_area(window.app_handle()).map(|(position, size)| (position.x + size.width, position.y + size.height / 2.0));
    // On a Mac this takes points, not pixels.
    let under_icon = icon.and_then(|(right, y)| Some((window.monitor_from_point(right, y).ok()??, right)));
    // The menu bar hides icons it has no room for.
    let Some((monitor, right)) = under_icon.or(window.primary_monitor()?.map(|m| (m, f64::MAX))) else {
        return Ok((0, true));
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (left, top) = (area.position.x as f64 / scale, area.position.y as f64 / scale);
    let (width, limit) = (area.size.width as f64 / scale, area.size.height as f64 / scale * 0.8);
    let panel_width = panel.width.min(width - 2.0 * MARGIN);
    let x = (right - panel_width).clamp(left + MARGIN, left + width - panel_width - MARGIN);
    // Once shown it stays put, since the icon shifts for a moment whenever its number changes.
    let position = if window.is_visible()? {
        let scale = window.scale_factor()?;
        let mut position = window.outer_position()?.to_logical(scale);
        match panel.held {
            Some(Side::Left(left)) => position.x = left as f64 / scale,
            Some(Side::Right(right)) => position.x = right as f64 / scale - panel_width,
            None => {}
        }
        position
    } else {
        LogicalPosition::new(x, top + GAP)
    };
    window.set_size(LogicalSize::new(panel_width, panel.height.ceil().min(limit)))?;
    window.set_position(position)?; // last, since resizing a hidden window moves its top
    Ok((position.x as i32, true))
}

/// Puts the window at the tray icon.
#[cfg(not(target_os = "macos"))]
fn place(window: &WebviewWindow, Panel { width, height, held }: Panel) -> tauri::Result<(i32, bool)> {
    /// Space between the panel and the tray icon.
    const GAP: f64 = 4.0;
    let Some(monitor) = window.primary_monitor()? else {
        return Ok((0, false));
    };
    let (area, scale) = (monitor.work_area(), monitor.scale_factor());
    let gap = (GAP * scale) as i32;
    let width = ((width * scale).round() as u32).min(area.size.width - 2 * gap as u32);
    let height = ((height * scale).ceil() as u32).min(area.size.height * 4 / 5);
    let panel = PhysicalSize::new(width, height);
    let screen = PhysicalRect { position: *monitor.position(), size: *monitor.size() };
    let corner = PhysicalPosition::new(area.position.x + area.size.width as i32, area.position.y + area.size.height as i32);
    let icon = icon_area(window.app_handle())?.unwrap_or(PhysicalRect { position: corner, size: PhysicalSize::new(0, 0) });
    let position = at_icon(icon, held, screen, *area, panel, gap);
    window.set_position(position)?;
    window.set_size(panel)?;
    Ok((position.x, position.y > icon.position.y))
}

/// Where the tray icon is. Windows gives a wider place in the tray for an icon that is hidden or off.
#[cfg(not(target_os = "macos"))]
fn icon_area(app: &AppHandle) -> tauri::Result<Option<PhysicalRect<i32, u32>>> {
    let Some(tray) = app.tray_by_id("tray") else {
        return Ok(None);
    };
    Ok(tray.rect()?.map(|icon| PhysicalRect { position: icon.position.to_physical(1.0), size: icon.size.to_physical(1.0) }))
}

/// Above the icon and centred on it unless a side is `held`, or below it if the taskbar is at the top. Never outside
/// `area`. A taskbar that hides automatically counts as showing, so that it never covers the cards and they never move
/// with it.
#[cfg(not(target_os = "macos"))]
fn at_icon(
    icon: PhysicalRect<i32, u32>,
    held: Option<Side>,
    screen: PhysicalRect<i32, u32>,
    area: PhysicalRect<i32, u32>,
    panel: PhysicalSize<u32>,
    gap: i32,
) -> PhysicalPosition<i32> {
    let (width, height) = (panel.width as i32, panel.height as i32);
    let x = match held {
        Some(Side::Left(left)) => left,
        Some(Side::Right(right)) => right - width,
        None => icon.position.x + (icon.size.width as i32 - width) / 2,
    };
    let icon_height = icon.size.height as i32; // that of the taskbar
    let top = icon.position.y.min(screen.position.y + screen.size.height as i32 - icon_height).max(screen.position.y);
    let above = top - gap - height;
    let y = if above >= area.position.y { above } else { top + icon_height + gap };
    let last = |start: i32, length: u32, panel: i32| start + length as i32 - panel - gap;
    PhysicalPosition::new(
        x.clamp(area.position.x + gap, last(area.position.x, area.size.width, width)),
        y.clamp(area.position.y + gap, last(area.position.y, area.size.height, height)),
    )
}

/// Where the pointer is on the page, if it is on it, whether it is on the menu bar icon, and the seconds since the last
/// click in any program. A Mac tells the page none of this, since its window never has the focus.
#[cfg(target_os = "macos")]
#[tauri::command]
fn pointer(window: WebviewWindow) -> tauri::Result<Value> {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
    }
    let clicked = [1, 3].map(|button| unsafe { CGEventSourceSecondsSinceLastEventType(1, button) }); // left and right
    let Some(primary) = window.primary_monitor()? else {
        return Ok(Value::Null);
    };
    // The pointer is scaled like the primary monitor, and the window like its own.
    let pointer = window.cursor_position()?.to_logical::<f64>(primary.scale_factor());
    let scale = window.scale_factor()?;
    let on = |corner: LogicalPosition<f64>, size: LogicalSize<f64>| {
        let (x, y) = (pointer.x - corner.x, pointer.y - corner.y);
        ((0.0..size.width).contains(&x) && (0.0..size.height).contains(&y)).then_some((x, y))
    };
    Ok(json!({
        "at": on(window.outer_position()?.to_logical(scale), window.outer_size()?.to_logical(scale)),
        "onIcon": icon_area(window.app_handle()).is_some_and(|(corner, size)| on(corner, size).is_some()),
        "clicked": clicked[0].min(clicked[1]),
    }))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn pointer() {}

/// The page draws the icon, because it already has fonts and a canvas. Without an extension the icon always shows,
/// since only its menu can quit the widget then.
#[tauri::command]
fn set_tray(app: AppHandle, rgba: Vec<u8>, size: u32, title: String, tooltip: String, visible: bool) -> tauri::Result<()> {
    let tray = app.tray_by_id("tray").expect("created in setup");
    // A Mac recolours a template icon to suit the menu bar. Only a Mac shows the title, in the menu bar's own font.
    tray.set_icon_templated(Some(Image::new_owned(rgba, size, size)))?;
    tray.set_title(Some(title))?;
    tray.set_tooltip(Some(tooltip))?;
    tray.set_visible(visible || standalone::is_on())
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
    let builder = tauri::Builder::default();
    // A hook may start it at any time, and that must not take the focus.
    #[cfg(target_os = "macos")]
    let builder = builder
        .activate_ignoring_other_apps(false)
        // Tauri would load the page again, without its cards. A new widget gets them sent again.
        .on_web_content_process_terminate(|webview| webview.app_handle().exit(1));
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut app = builder
        .manage(Clients::default())
        .manage(View::default())
        .invoke_handler(tauri::generate_handler![ready, foreground_title, open_codex_thread, raise_terminal, send, send_to, show, hide, pointer, set_tray, notifications::notify, notifications::unnotify])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                let window = app.get_webview_window("main").expect("in the configuration");
                window.set_shadow(true)?;
                behave_like_a_panel(&window)?;
            }
            let Ok(lock) = lock(app.handle()) else {
                if standalone::is_on() {
                    // On its own thread: a message box here would let window events in before the app is ready.
                    let _ = thread::spawn(|| native::tell("Beekeeper is already running. Its icon is in the tray.")).join();
                }
                std::process::exit(0);
            };
            app.manage(lock);
            notifications::start(app.handle());
            let handle = app.handle().clone();
            if standalone::is_on() {
                standalone::write_scripts();
                if std::env::args().any(|arg| arg == "--login") {
                    thread::spawn(|| standalone::install("check")); // asks nothing, but renews what the hooks run
                } else {
                    thread::spawn(move || standalone::offer_hooks(false));
                }
            } else {
                thread::spawn(move || exit_when_alone(handle));
            }
            let handle = app.handle().clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(3)); // Windows lists the icon a moment after it appears
                if native::show_tray_icon() == Some(true) {
                    thread::sleep(Duration::from_secs(1)); // and moves it a moment after this
                    let _ = handle.emit("icon-moved", ());
                }
            });

            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&quit])?;
            if standalone::is_on() {
                standalone::add_menu_items(app.handle(), &menu)?;
            }
            TrayIconBuilder::with_id("tray")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    if event.id() != "quit" {
                        return standalone::on_menu(event.id().as_ref());
                    }
                    // Tells the extensions not to start it again. Without this file the hooks don't either.
                    send(json!({ "type": "quit" }), app.state());
                    if let (false, Some(folder)) = (standalone::is_on(), standalone::folder()) {
                        let _ = fs::remove_file(folder.join("widget.json"));
                    }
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
                if let (Some(panel), Some(window)) = (view, window.get_webview_window(window.label())) {
                    let _ = place(&window, panel);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("could not start the widget");
    // No Dock icon, and showing a card does not take the focus. Set before the window exists, or macOS keeps it out of
    // the Spaces of full-screen apps.
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            notifications::clear(); // they lead nowhere without the widget
            if let Ok(dir) = app.path().app_local_data_dir() {
                let _ = fs::remove_file(dir.join("endpoint.json"));
            }
        }
    });
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::time::Instant;
    use winreg::{enums::*, RegKey, RegValue};

    /// A key for one test, kept in memory only and deleted afterwards.
    struct TestKey(String, RegKey);

    impl TestKey {
        fn new(name: &str) -> Self {
            let path = format!(r"Software\beekeeper-test-{name}-{}", std::process::id());
            let key = create(&RegKey::predef(HKEY_CURRENT_USER), &path);
            Self(path, key)
        }
    }

    impl Drop for TestKey {
        fn drop(&mut self) {
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&self.0);
        }
    }

    fn create(parent: &RegKey, name: &str) -> RegKey {
        parent.create_subkey_with_options_flags(name, REG_OPTION_VOLATILE, KEY_ALL_ACCESS).unwrap().0
    }

    #[test]
    fn finds_its_icon_among_very_large_pictures() {
        const EXE: &str = r"C:\Beekeeper\bin\agent-notifier-widget.exe";
        let settings = TestKey::new("icons");
        let picture = RegValue { bytes: vec![0x5a; 16 * 1024 * 1024].into(), vtype: REG_BINARY };
        for (name, path) in [
            ("1", Some(r"C:\Other\other.exe")),
            ("2", Some(r"c:\beekeeper\BIN\agent-notifier-widget.exe")),
            ("3", Some(r"C:\Older\bin\agent-notifier-widget.exe")),
            ("4", None),
        ] {
            let icon = create(&settings.1, name);
            icon.set_raw_value("IconSnapshot", &picture).unwrap();
            if let Some(path) = path {
                icon.set_value("ExecutablePath", &path).unwrap();
            }
        }

        let start = Instant::now();
        let found = native::icons_of(&settings.1, EXE);
        let took = start.elapsed();

        let paths: Vec<String> = found.iter().map(|icon| icon.get_value("ExecutablePath").unwrap()).collect();
        assert_eq!(paths, [r"c:\beekeeper\BIN\agent-notifier-widget.exe"]);
        assert!(took < Duration::from_secs(1), "took {took:?}");
        found[0].set_value("IsPromoted", &1u32).unwrap(); // the widget writes to what it finds
    }

    fn rect(x: i32, y: i32, width: u32, height: u32) -> PhysicalRect<i32, u32> {
        PhysicalRect { position: PhysicalPosition::new(x, y), size: PhysicalSize::new(width, height) }
    }

    #[test]
    fn cards_sit_at_the_tray_icon() {
        let screen = rect(0, 0, 3440, 1440);
        let place_held = |icon, held| {
            let PhysicalPosition { x, y } = at_icon(icon, held, screen, screen, PhysicalSize::new(522, 300), 6);
            (x, y)
        };
        let place = |icon| place_held(icon, None);
        assert_eq!(place(rect(3011, 1356, 36, 84)), (2768, 1050)); // centred on the icon, just above it
        assert_eq!(place(rect(3400, 1356, 36, 84)), (2912, 1050)); // pushed in from the right edge
        assert_eq!(place(rect(3011, 0, 36, 84)), (2768, 90)); // the taskbar is at the top
        assert_eq!(place(rect(3011, 1438, 36, 84)), (2768, 1050)); // the taskbar has slid out of sight, at the bottom
        assert_eq!(place(rect(3011, -82, 36, 84)), (2768, 90)); // and at the top
        let icon = rect(3011, 1356, 36, 84);
        assert_eq!(place_held(icon, Some(Side::Right(3200))), (2678, 1050)); // the user dragged the left side
        assert_eq!(place_held(icon, Some(Side::Left(2800))), (2800, 1050)); // and the right one
        assert_eq!(place_held(icon, Some(Side::Right(400))), (6, 1050)); // never outside the screen
    }
}
