// Rule tables of the bridge's defense in depth.
// Blocks marked "Copied from Nod" come from Nod nod-v0.11.0 (src/server/computer-use.ts),
// Copyright 2026 n8n GmbH, Apache License 2.0. They are unchanged except for the added `export`.

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, systemKeys), to be resynchronized on each Nod upgrade.
export const systemKeys = new Set([
  'cmd+shift+esc',
  'cmd+shift+q',
  'cmd+opt+shift+q',
  'cmd+ctrl+q',
  'cmd+opt+esc',
  'cmd+space',
  'ctrl+space',
  'cmd+tab',
  'cmd+shift+tab',
  'cmd+opt+d',
  'cmd+ctrl+f',
  'cmd+opt+shift+esc',
  'cmd+shift+3',
  'cmd+shift+4',
  'cmd+shift+5',
  'cmd+shift+6',
  'cmd+ctrl+shift+3',
  'cmd+ctrl+shift+4',
  'cmd+ctrl+power',
  'ctrl+opt+power',
  'cmd+opt+power',
  'ctrl+up',
  'ctrl+down',
  'ctrl+left',
  'ctrl+right',
]);

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, otherSystemKeys, required by systemShortcut), to be resynchronized on each Nod upgrade.
export const otherSystemKeys = new Set([
  'opt+space',
  'opt+tab',
  'opt+shift+tab',
  'ctrl+opt+tab',
  'ctrl+esc',
  'opt+f1',
  'ctrl+opt+backspace',
  'opt+f2',
  'opt+f3',
  'opt+f4',
  'ctrl+opt+delete',
  'ctrl+opt+del',
  'ctrl+shift+esc',
  'ctrl+opt+t',
  'ctrl+opt+l',
  'ctrl+opt+up',
  'ctrl+opt+down',
  'ctrl+opt+left',
  'ctrl+opt+right',
  'print',
  'shift+print',
  'opt+print',
  ...Array.from({ length: 12 }, (_, index) => `ctrl+opt+f${index + 1}`),
]);

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, modifierNames), to be resynchronized on each Nod upgrade.
export const modifierNames: Record<string, string> = {
  command: 'cmd',
  meta: 'cmd',
  super: 'cmd',
  win: 'cmd',
  windows: 'cmd',
  lwin: 'cmd',
  rwin: 'cmd',
  logo: 'cmd',
  mod4: 'cmd',
  '⌘': 'cmd',
  control: 'ctrl',
  ctl: 'ctrl',
  '⌃': 'ctrl',
  option: 'opt',
  alt: 'opt',
  '⌥': 'opt',
  '⇧': 'shift',
  escape: 'esc',
};

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, systemShortcut), to be resynchronized on each Nod upgrade.
export function systemShortcut(keys: string, platform: string = process.platform) {
  const parts = keys
    .toLowerCase()
    .replace(/\s/g, '')
    .split('+')
    .map((part) => modifierNames[part.trim()] ?? part.trim());
  const key = parts.pop() ?? '';
  const pressed = [...parts, key];
  return (
    (platform !== 'darwin' &&
      (pressed.includes('cmd') || pressed.includes('print') || pressed.includes('sysrq'))) ||
    [...(platform === 'darwin' ? systemKeys : otherSystemKeys)].some((blocked) => {
      const needed = blocked.split('+');
      return needed.at(-1) === key && needed.slice(0, -1).every((part) => parts.includes(part));
    })
  );
}

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, leaf), to be resynchronized on each Nod upgrade.
export function leaf(id: string) {
  return id.trim().toLowerCase().split(/[\\/]/).at(-1) ?? '';
}

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, appKey), to be resynchronized on each Nod upgrade.
export function appKey(id: string) {
  return leaf(id).replace(/\.(exe|desktop)$/, '');
}

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, blockedApps), to be resynchronized on each Nod upgrade.
export const blockedApps: Array<[RegExp, string]> = [
  [/^(dev\.nod\.desktop(\..+)?|com\.github\.electron|io\.n8n\.nod|nod)$/, 'Nod itself'],
  [
    /^(com\.apple\.terminal|com\.googlecode\.iterm2|dev\.warp\.warp.*|com\.mitchellh\.ghostty|net\.kovidgoyal\.kitty|(io|org)\.alacritty|co\.zeit\.hyper|com\.github\.wez\.wezterm|org\.wezfurlong\.wezterm|com\.raphaelamorim\.rio|org\.tabby|wt|windowsterminal|cmd|powershell(_ise)?|pwsh|conhost|openconsole|wsl|bash|mintty|org\.gnome\.terminal|org\.gnome\.console|org\.gnome\.ptyxis|ptyxis|kgx|gnome-terminal(-server)?|org\.kde\.konsole|konsole|org\.kde\.yakuake|yakuake|guake|xterm|uxterm|com\.gexperts\.tilix|tilix|terminator|kitty|alacritty|wezterm|xfce4-terminal|lxterminal|terminology|foot|x-terminal-emulator)$/,
    'a terminal',
  ],
  [
    /^(com\.apple\.scripteditor2|com\.apple\.automator|com\.apple\.shortcuts|com\.raycast\.macos|com\.runningwithcrayons\.alfred|com\.docker\.docker|docker desktop|wscript|cscript|mshta|rundll32|regsvr32|org\.python\..*|python[w0-9.]*|node)$/,
    'an app that runs scripts or commands',
  ],
  [
    /^(com\.apple\.systempreferences|com\.apple\.settings|com\.apple\.keychainaccess|com\.apple\.activitymonitor|com\.apple\.diskutility|com\.apple\.securityagent|com\.apple\.migrateassistant|com\.apple\.installer|com\.apple\.loginwindow|systemsettings|control|mmc|regedit|regedt32|taskmgr|gpedit|msconfig|secpol|lusrmgr|compmgmt|services|eventvwr|devmgmt|diskmgmt|consent|credentialuibroker|logonui|lockapp|org\.gnome\.settings|gnome-control-center|org\.kde\.systemsettings|org\.gnome\.seahorse\.application|seahorse|org\.gnome\.diskutility|gnome-disks|org\.gnome\.systemmonitor|gnome-system-monitor|org\.kde\.plasma-systemmonitor|org\.kde\.kwalletmanager5?|kwalletmanager5?|polkit-.*|org\.gnome\.software|software-properties-.*|synaptic|sechealthui|securityhealthsystray|gcr-prompter|pinentry.*|quickassist|msra|mstsc|logoff|tsdiscon|shutdown|schtasks|certutil|reg|sc|net1?|wmic|msiexec|systemreset|rstrui|credwiz|systemproperties.*|msdt|resmon|perfmon|netplwiz|useraccountcontrolsettings|rekeywiz|sysdm)$/,
    'system settings or security',
  ],
  [
    /^(searchhost|searchapp|searchui|startmenuexperiencehost|shellexperiencehost|applicationframehost|gnome-shell|org\.gnome\.shell.*|plasmashell|krunner|org\.kde\.krunner)$/,
    'the system shell or search, which can start any app',
  ],
  [
    /^(com\.apple\.finder|explorer|org\.gnome\.nautilus|nautilus|org\.kde\.dolphin|dolphin|nemo|thunar|pcmanfm|caja)$/,
    'a file manager; use the files tool for local files',
  ],
  [
    /(^com\.apple\.passwords$)|1password|onepassword|bitwarden|dashlane|lastpass|keepass|nordpass|enpass|proton\.pass|keeper/,
    'a password manager',
  ],
  [/ledger\.live|exodus|electrum|trezor|metamask|phantom|wallet/, 'a crypto wallet'],
];

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, viewOnlyApps), to be resynchronized on each Nod upgrade.
export const viewOnlyApps: Array<[RegExp, string]> = [
  [
    /^(com\.google\.chrome.*|com\.apple\.safari.*|company\.thebrowser\..*|org\.mozilla\.(?!thunderbird).*|com\.microsoft\.edge.*|com\.brave\.browser.*|com\.operasoftware\..*|com\.vivaldi\..*|app\.zen-browser\..*|com\.kagi\..*|ai\.perplexity\..*|com\.openai\.atlas.*|org\.chromium\..*|chrome|google-chrome(-stable|-beta)?|chromium(-browser)?|msedge|microsoft-edge(-stable)?|firefox(-esr)?|brave(-browser)?|opera|vivaldi(-stable)?|arc|librewolf|zen|org\.gnome\.epiphany|epiphany)$/,
    "a web browser; use Nod's own browser for websites",
  ],
  [
    /^(com\.microsoft\.vscode.*|com\.visualstudio\.code.*|com\.todesktop\..*|com\.exafunction\..*|dev\.zed\..*|com\.jetbrains\..*|com\.apple\.dt\.xcode|com\.stablyai\.orca|code(-insiders)?|cursor|windsurf|zed|devenv|jetbrains-.*|idea64|pycharm64|webstorm64)$/,
    'a code editor that can run commands',
  ],
];

// Copied from Nod nod-v0.11.0 (src/server/computer-use.ts, systemMenu), to be resynchronized on each Nod upgrade.
export const systemMenu =
  /^(apple|services|restart|shut down|log out\b.*|lock screen|force quit\b.*|system settings|system preferences|sleep|about this mac|recent items)(…|\.\.\.)?$/i;

// Additions specific to the bridge (not in Nod): Spotlight starts any app. Personal apps live in the local file
// blocked-apps.txt (see LOCAL_BLOCKLIST_PATH), never in the code.
// Identifiers are compared in lowercase (see leaf). The lines below, which close the apps that run
// commands or drive a shell without being terminals, come from a sweep of /Applications, /Applications/Utilities
// and ~/Applications: some are not installed today, they are listed to close the door in advance.
export const bridgeBlockedApps: Array<[RegExp, string]> = [
  [/^com\.apple\.spotlight$/, 'Spotlight, which can start any app'],
  // A desktop AI agent runs shell commands on request: typing into it amounts to opening a terminal.
  // Every sub-bundle of Claude desktop (including the artifact apps com.anthropic.claudefordesktop.artifact-app.<id>) is closed with it.
  [
    /^(com\.google\.antigravity(-ide)?|com\.anthropic\.(claudefordesktop(\..+)?|claude-code.*)|ai\.opencode\..*|com\.anysphere\..*|com\.openai\.(codex.*|chat)|com\.block\.goose)$/,
    'an AI agent app that can run shell commands',
  ],
  // A VM or a container gives a full shell (root in the guest) without going through a terminal.
  [
    /^(dev\.kdrag0n\.macvirt|com\.utmapp\.utm|com\.github\.cirruslabs\.tart|com\.vmware\.fusion|com\.parallels\.desktop.*|org\.virtualbox\..*|io\.podman[-_]desktop.*|io\.rancherdesktop.*|dev\.wouter\.davit)$/,
    'a virtual machine or container manager',
  ],
  // A remote desktop or remote shell client drives another machine, or the Mac itself through its local address.
  [
    /^(com\.philandro\.anydesk|com\.apple\.screensharing|com\.moonlight-stream\.moonlight|com\.teamviewer\..*|com\.microsoft\.rdc\..*|com\.termius.*|com\.panic\.prompt.*)$/,
    'a remote desktop or remote shell client',
  ],
];

// Addition specific to the bridge (not in Nod): browser read-only like the others, same reason as the Nod rule.
export const bridgeViewOnlyApps: Array<[RegExp, string]> = [
  [/^com\.phibrowser\..*$/, "a web browser; use Nod's own browser for websites"],
];
