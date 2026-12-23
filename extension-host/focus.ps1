# Brings the terminal window of a process forward, and its tab in Windows Terminal.
# VS Code's own terminals are left to the extension.
param([int]$ProcessId, [string]$Name)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Native -Name Window -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
'@
$automation = [System.Windows.Automation.AutomationElement]
$parents = @{}
Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name | ForEach-Object { $parents[[int]$_.ProcessId] = $_ }

$windows = @()
for ($id = $ProcessId; $parents.ContainsKey($id) -and -not $windows; $id = [int]$parents[$id].ParentProcessId) {
  if ($parents[$id].Name -in 'Code.exe', 'Code - Insiders.exe', 'Cursor.exe', 'explorer.exe') { exit }
  # A classic console window belongs to its shell as far as UI Automation can tell.
  $same = New-Object System.Windows.Automation.PropertyCondition($automation::ProcessIdProperty, $id)
  $windows = @($automation::RootElement.FindAll('Children', $same))
}
if (-not $windows) { exit }

$target = $windows[0]
$isTab = New-Object System.Windows.Automation.PropertyCondition($automation::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
foreach ($window in $windows) {
  $tab = $window.FindAll('Descendants', $isTab) | Where-Object { $Name -and $_.Current.Name.EndsWith($Name) } | Select-Object -First 1
  if ($tab) {
    $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
    $target = $window
    break
  }
}
$handle = [IntPtr]$target.Current.NativeWindowHandle
if ([Native.Window]::IsIconic($handle)) { [void][Native.Window]::ShowWindow($handle, 9) }
[void][Native.Window]::SetForegroundWindow($handle)
