$ErrorActionPreference = 'Stop'
if (-not [Console]::IsOutputRedirected) { throw 'A private broker pipe is required' }
Add-Type -AssemblyName System.Security
$dir = Join-Path $env:LOCALAPPDATA 'WorldJigsaw\Tunnel'
$file = Join-Path $dir 'staging-token.dpapi'
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($path in @($dir, $file)) {
    $item = Get-Item -LiteralPath $path
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
    $acl = Get-Acl -LiteralPath $path
    if (-not $acl.AreAccessRulesProtected) { throw 'Credential ACL inherits permissions' }
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($userSid, 'S-1-5-18')) {
        throw 'Unexpected credential owner'
    }
    foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin @($userSid, 'S-1-5-18')) {
            throw 'Unexpected credential principal'
        }
    }
}
$blob = [IO.File]::ReadAllBytes($file)
$token = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, 'CurrentUser')
try {
    $stream = [Console]::OpenStandardOutput()
    $stream.Write($token, 0, $token.Length)
    $stream.Flush()
} finally {
    [Array]::Clear($token, 0, $token.Length)
}
