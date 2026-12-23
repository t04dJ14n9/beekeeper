# Does what `code <folder>` does: the running VS Code brings the window with that folder forward.
# Windows allows that only after recent input to this process, so send it an empty mouse event first.
# Usage: raise.ps1 <Code.exe> <its arguments>
Add-Type -Namespace Native -Name Input -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct Mouse { public uint Kind, Padding; public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra; }
[DllImport("user32.dll")] public static extern uint SendInput(uint count, Mouse[] inputs, int size);
[DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int process);
'@
$nothing = New-Object 'Native.Input+Mouse[]' 1
[void][Native.Input]::SendInput(1, $nothing, [Runtime.InteropServices.Marshal]::SizeOf([type]'Native.Input+Mouse'))
[void][Native.Input]::AllowSetForegroundWindow(-1)
$code, $arguments = $args
& $code @arguments
