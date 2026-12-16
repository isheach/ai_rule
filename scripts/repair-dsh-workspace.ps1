#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Workspace,
    [switch]$Apply,
    [string]$Restore
)
$ErrorActionPreference = 'Stop'
if ($Apply -and $Restore) { throw 'Select Apply or Restore, never both.' }
if ($Workspace -notmatch '^[A-Za-z]:[\\/]') { throw 'Use an absolute local workspace.' }
$item = Get-Item -LiteralPath $Workspace -Force
if (!$item.PSIsContainer -or !$item.Parent) { throw 'Select an individual project directory.' }
for ($p=$item; $p; $p=$p.Parent) {
    if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Select the physical workspace.' }
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$acl = $item.GetAccessControl([Security.AccessControl.AccessControlSections]'Access,Owner')
if (!$acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($sid)) { throw 'Only the current owner may opt in.' }
$right = [Security.AccessControl.FileSystemRights]::TakeOwnership
$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
$list = $raw.DiscretionaryAcl
if ($null -eq $list) { throw 'Missing access list.' }
function Set-WorkspaceDacl {
    $bytes = New-Object byte[] $raw.BinaryLength
    $raw.GetBinaryForm($bytes,0)
    $acl.SetSecurityDescriptorBinaryForm($bytes,'Access')
    $item.SetAccessControl($acl)
}
$entries = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
$exists = @($entries | Where-Object {
    $_.IdentityReference.Equals($sid) -and $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band $right)
}).Count -gt 0
if ($Restore) {
    $meta = Get-Content -LiteralPath $Restore -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($meta.directory -ine $item.FullName -or $meta.sid -ne $sid.Value -or !$meta.added) { throw 'Wrong rollback record.' }
    if (!$exists) { throw 'The grant is no longer present.' }
    $index = -1
    for ($i=0; $i -lt $list.Count; $i++) {
        $ace=$list[$i]
        if ($ace.AceType -eq 'AccessAllowed' -and $ace.SecurityIdentifier.Equals($sid) -and $ace.AceFlags -eq 'None' -and $ace.AccessMask -eq [int]$right) {
            $index=$i
        }
    }
    if ($index -lt 0) { throw 'The isolated grant was changed. No access list was overwritten.' }
    $list.RemoveAce($index)
    Set-WorkspaceDacl
    return 'Restored the prior access list.'
}
if (!$Apply -or $exists) {
    return [pscustomobject]@{workspace=$item.FullName;explicitOwnerRight=$exists;changed=$false}
}
$dir = Join-Path $env:LOCALAPPDATA 'DSH\workspace-recovery'
[void][IO.Directory]::CreateDirectory($dir)
$backup = Join-Path $dir (([Guid]::NewGuid().ToString('N'))+'.json')
[pscustomobject]@{directory=$item.FullName;sid=$sid.Value;access=$acl.GetSecurityDescriptorSddlForm('Access');added=$true} |
    ConvertTo-Json | Set-Content -LiteralPath $backup -Encoding UTF8
# Preserve the byte order of pre-existing ACEs, including Windows directories
# with interleaved inherited entries. Never reorder or bypass deny rules.
if (@($entries | Where-Object { $_.AccessControlType -eq 'Deny' -and ($_.FileSystemRights -band $right) }).Count) {
    throw 'An existing deny rule must remain effective.'
}
$ace = [Security.AccessControl.CommonAce]::new('None','AccessAllowed',[int]$right,$sid,$false,$null)
$index=0
while($index -lt $list.Count -and !$list[$index].IsInherited){$index++}
$list.InsertAce($index,$ace)
Set-WorkspaceDacl
[pscustomobject]@{workspace=$item.FullName;changed=$true;backup=$backup}
