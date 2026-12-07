; BULC MCP — Windows installer script (Inno Setup 6, Unicode; this file is UTF-8 with BOM).
;
; Do not compile this file by hand: `npm run build:installer` (installer/build.mjs) stages the files, then runs ISCC with
;   /DAppVersion=<package.json version> /DStageDir=<dist\stage> /DLicenseKo=<license.ko.txt> /DLicenseEn=<license.en.txt>
;   /DIconFile=<bulc-mcp.ico>
;
; Silent use:
;   BULC-MCP-Setup-<v>.exe /VERYSILENT                          install and connect every detected AI app
;   BULC-MCP-Setup-<v>.exe /VERYSILENT /CLIENTS=claude-desktop,gemini-cli
;   BULC-MCP-Setup-<v>.exe /VERYSILENT /NOCLIENTS               install only
; Ontology packs delivered next to the Setup.exe (packs\<folder>\*.yaml) are imported after the files are copied.

#ifndef AppVersion
  #error AppVersion is not defined - build with: npm run build:installer
#endif
#ifndef StageDir
  #error StageDir is not defined - build with: npm run build:installer
#endif
#ifndef LicenseKo
  #error LicenseKo is not defined - build with: npm run build:installer
#endif
#ifndef LicenseEn
  #error LicenseEn is not defined - build with: npm run build:installer
#endif
#ifndef IconFile
  #error IconFile is not defined - build with: npm run build:installer
#endif

; AppName is the technical name (Start-menu group, version resource). The title users see is the custom message
; AppDisplayName: "불씨 BUL:C MCP" in Korean (a colon cannot be part of a folder name, so the group stays "BULC MCP").
#define AppName "BULC MCP"
#define AppPublisher "Meteor Simulation Inc."
#define AppURL "https://github.com/Meteor-Simulation/bulc-mcp"

[Setup]
AppId={{1D355397-04E0-4886-9407-887893C00DFE}
AppName={cm:AppDisplayName}
AppVersion={#AppVersion}
AppVerName={cm:AppDisplayName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
AppCopyright=Copyright (C) 2025-2026 {#AppPublisher}
VersionInfoVersion={#AppVersion}
VersionInfoCompany={#AppPublisher}
VersionInfoDescription={#AppName} Setup
VersionInfoProductName={#AppName}
VersionInfoProductVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\bulc-mcp
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
DisableDirPage=auto
DirExistsWarning=no
UsePreviousAppDir=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\bulc-mcp.ico
UninstallDisplayName={cm:AppDisplayName}
OutputBaseFilename=BULC-MCP-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=auto
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"; LicenseFile: "{#LicenseEn}"
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"; LicenseFile: "{#LicenseKo}"

[CustomMessages]
english.AppDisplayName=BULC MCP
korean.AppDisplayName=불씨 BUL:C MCP
english.ConnectTitle=Connect AI apps
english.ConnectDesc=Choose the AI apps that should use BULC MCP.
english.ConnectNote=Only apps installed on this PC are touched; apps that are not installed are skipped. Each configuration file is backed up before it is changed. ChatGPT on the web and the Gemini web app accept only remote servers and cannot be connected.
english.ClientClaudeDesktop=Claude Desktop
english.ClientClaudeCode=Claude Code
english.ClientChatGPT=ChatGPT desktop app and Codex (app, CLI, IDE extension)
english.ClientGeminiCLI=Gemini CLI
english.ClientAntigravity=Google Antigravity
english.ClientCursor=Cursor
english.ClientVSCode=VS Code (Copilot Chat)
english.ReadyClients=AI apps to connect:
english.ReadyNoClients=(none - connect later from Start menu > BULC MCP > Reconnect AI apps)
english.StatusPack=Importing the ontology pack %1...
english.StatusConnect=Connecting the AI apps...
english.OpenGuide=Open the quick guide
english.OpenResult=Show the connection result
english.ShortcutGuide=Quick guide
english.ShortcutReconnect=Reconnect AI apps
english.ShortcutDoctor=Check connection
english.ShortcutUninstall=Uninstall BULC MCP
english.FinishedOk=BULC MCP is installed and connected to your AI apps.%n%nQuit each connected AI app completely and start it again. Keep the BULC desktop app running while you work.
english.FinishedPartial=BULC MCP is installed, but some AI apps could not be connected. "Show the connection result" explains why and what to do.
english.FinishedFailed=BULC MCP is installed, but no AI app was connected (none was found, or connecting failed). "Show the connection result" explains why. After installing an AI app, run Start menu > BULC MCP > Reconnect AI apps.
english.FinishedSkipped=BULC MCP is installed. Connecting AI apps was skipped; run Start menu > BULC MCP > Reconnect AI apps at any time.
english.PacksFailed=These ontology packs could not be imported: %1. Run Start menu > BULC MCP > Check connection, or import them again with "bulc-mcp import-pack".
english.UninstallDone=BULC MCP was removed, and its entries were removed from your AI apps (the earlier configuration files are kept as *.bulc-mcp-backup).%n%nYour own ontology packs were kept in:%n%1
korean.ConnectTitle=AI 앱 연결
korean.ConnectDesc=BULC MCP를 쓸 AI 앱을 고르세요.
korean.ConnectNote=이 PC에 설치된 앱만 연결하고, 설치되지 않은 앱은 건드리지 않습니다.%n설정 파일은 바꾸기 전에 백업합니다.%n웹 ChatGPT와 Gemini 웹 앱은 원격 서버만 받으므로 연결할 수 없습니다.
korean.ClientClaudeDesktop=Claude Desktop
korean.ClientClaudeCode=Claude Code
korean.ClientChatGPT=ChatGPT 데스크톱 앱 · Codex (앱, CLI, IDE 확장)
korean.ClientGeminiCLI=Gemini CLI
korean.ClientAntigravity=Google Antigravity
korean.ClientCursor=Cursor
korean.ClientVSCode=VS Code (Copilot 채팅)
korean.ReadyClients=연결할 AI 앱:
korean.ReadyNoClients=(없음 - 나중에 시작 메뉴 > BULC MCP > AI 앱 다시 연결에서 연결)
korean.StatusPack=온톨로지 팩(%1)을 가져오는 중입니다...
korean.StatusConnect=AI 앱에 연결하는 중입니다...
korean.OpenGuide=사용 안내 열기
korean.OpenResult=연결 결과 보기
korean.ShortcutGuide=사용 안내
korean.ShortcutReconnect=AI 앱 다시 연결
korean.ShortcutDoctor=연결 점검
korean.ShortcutUninstall=BULC MCP 제거
korean.FinishedOk=BULC MCP를 설치하고 AI 앱에 연결했습니다.%n%n연결한 AI 앱을 완전히 종료한 뒤 다시 실행하세요. 작업하는 동안 BULC 데스크톱 앱을 실행해 두세요.
korean.FinishedPartial=BULC MCP를 설치했지만 일부 AI 앱은 연결하지 못했습니다. '연결 결과 보기'에서 이유와 해결 방법을 확인하세요.
korean.FinishedFailed=BULC MCP를 설치했지만 연결된 AI 앱이 없습니다(앱을 찾지 못했거나 연결에 실패했습니다). '연결 결과 보기'에서 이유를 확인하세요. AI 앱을 설치한 뒤에는 시작 메뉴 > BULC MCP > AI 앱 다시 연결을 실행하세요.
korean.FinishedSkipped=BULC MCP를 설치했습니다. AI 앱 연결은 건너뛰었습니다. 시작 메뉴 > BULC MCP > AI 앱 다시 연결로 언제든 연결할 수 있습니다.
korean.PacksFailed=다음 온톨로지 팩을 가져오지 못했습니다: %1. 시작 메뉴 > BULC MCP > 연결 점검을 실행하거나 "bulc-mcp import-pack"으로 다시 가져오세요.
korean.UninstallDone=BULC MCP를 제거했고 AI 앱의 등록도 지웠습니다(바꾸기 전 설정 파일은 *.bulc-mcp-backup으로 남아 있습니다).%n%n직접 만든 온톨로지 팩은 지우지 않았습니다:%n%1

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{cm:ShortcutGuide}"; Filename: "{app}\guide\index.html"; IconFilename: "{app}\bulc-mcp.ico"
Name: "{group}\{cm:ShortcutReconnect}"; Filename: "{app}\reconnect.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\bulc-mcp.ico"
Name: "{group}\{cm:ShortcutDoctor}"; Filename: "{app}\doctor.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\bulc-mcp.ico"
Name: "{group}\{cm:ShortcutUninstall}"; Filename: "{uninstallexe}"; IconFilename: "{app}\bulc-mcp.ico"

[Run]
Filename: "{app}\guide\index.html"; Description: "{cm:OpenGuide}"; Flags: postinstall shellexec skipifsilent nowait
Filename: "{app}\setup-result.html"; Description: "{cm:OpenResult}"; Flags: postinstall shellexec skipifsilent nowait; Check: ResultPageExists

[UninstallRun]
; remove this server's entries from the AI apps before the files go (entries of other programs are kept)
Filename: "{app}\runtime\node.exe"; Parameters: """{app}\app\build\server.js"" uninstall --yes"; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveClientEntries"

[UninstallDelete]
Type: files; Name: "{app}\setup-result.html"
Type: dirifempty; Name: "{app}"

[Code]
const
  ClientCount = 7;

var
  ClientsPage: TInputOptionWizardPage;
  ConnectExit: Integer;
  PacksFailed: String;

function ClientId(I: Integer): String;
begin
  case I of
    0: Result := 'claude-desktop';
    1: Result := 'claude-code';
    2: Result := 'chatgpt';
    3: Result := 'gemini-cli';
    4: Result := 'antigravity';
    5: Result := 'cursor';
  else
    Result := 'vscode';
  end;
end;

function HasSwitch(const Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then
    begin
      Result := True;
      Exit;
    end;
end;

function Quote(const S: String): String;
begin
  Result := '"' + S + '"';
end;

function SelectedClients(): String;
var
  I: Integer;
begin
  Result := '';
  for I := 0 to ClientCount - 1 do
    if ClientsPage.Values[I] then
    begin
      if Result <> '' then
        Result := Result + ',';
      Result := Result + ClientId(I);
    end;
end;

procedure InitializeWizard();
var
  I: Integer;
  Preset: String;
begin
  ConnectExit := -1;
  PacksFailed := '';
  ClientsPage := CreateInputOptionPage(wpSelectDir, CustomMessage('ConnectTitle'), CustomMessage('ConnectDesc'),
    CustomMessage('ConnectNote'), False, False);
  ClientsPage.Add(CustomMessage('ClientClaudeDesktop'));
  ClientsPage.Add(CustomMessage('ClientClaudeCode'));
  ClientsPage.Add(CustomMessage('ClientChatGPT'));
  ClientsPage.Add(CustomMessage('ClientGeminiCLI'));
  ClientsPage.Add(CustomMessage('ClientAntigravity'));
  ClientsPage.Add(CustomMessage('ClientCursor'));
  ClientsPage.Add(CustomMessage('ClientVSCode'));
  // /CLIENTS=a,b on the command line, else the choice of the previous installation, else everything
  Preset := Lowercase(ExpandConstant('{param:CLIENTS|}'));
  if Preset = '' then
    Preset := GetPreviousData('Clients', '');
  if Preset = '' then
    Preset := 'all';
  Preset := ',' + Preset + ',';
  for I := 0 to ClientCount - 1 do
    ClientsPage.Values[I] := (not HasSwitch('/NOCLIENTS')) and ((Pos(',all,', Preset) > 0) or (Pos(',' + ClientId(I) + ',', Preset) > 0));
end;

// the "Ready to Install" page also lists the AI apps that will be connected
function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo,
  MemoTasksInfo: String): String;
var
  I: Integer;
  Apps: String;
begin
  Apps := '';
  for I := 0 to ClientCount - 1 do
    if ClientsPage.Values[I] then
      Apps := Apps + NewLine + Space + ClientsPage.CheckListBox.ItemCaption[I];
  if Apps = '' then
    Apps := NewLine + Space + CustomMessage('ReadyNoClients');
  Result := MemoDirInfo;
  if Result <> '' then
    Result := Result + NewLine + NewLine;
  Result := Result + CustomMessage('ReadyClients') + Apps;
end;

procedure RegisterPreviousData(PreviousDataKey: Integer);
begin
  SetPreviousData(PreviousDataKey, 'Clients', SelectedClients());
end;

function RunNode(const Params: String; var Code: Integer): Boolean;
begin
  Log('node ' + Params);
  Result := ExecAndLogOutput(ExpandConstant('{app}\runtime\node.exe'), Params, ExpandConstant('{app}'), SW_HIDE,
    ewWaitUntilTerminated, Code, nil);
  Log(Format('exit code %d', [Code]));
end;

function ServerJs(): String;
begin
  Result := Quote(ExpandConstant('{app}\app\build\server.js'));
end;

procedure ImportSideloadedPacks();
var
  FindRec: TFindRec;
  Dir: String;
  Code: Integer;
begin
  Dir := ExpandConstant('{src}\packs');
  if not DirExists(Dir) then
    Exit;
  if FindFirst(Dir + '\*', FindRec) then
  try
    repeat
      if ((FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) and (FindRec.Name <> '.') and (FindRec.Name <> '..') then
      begin
        WizardForm.StatusLabel.Caption := FmtMessage(CustomMessage('StatusPack'), [FindRec.Name]);
        if (not RunNode(ServerJs() + ' import-pack ' + Quote(Dir + '\' + FindRec.Name) + ' --overwrite', Code)) or (Code <> 0) then
        begin
          if PacksFailed <> '' then
            PacksFailed := PacksFailed + ', ';
          PacksFailed := PacksFailed + FindRec.Name;
        end;
      end;
    until not FindNext(FindRec);
  finally
    FindClose(FindRec);
  end;
end;

procedure ConnectClients();
var
  Clients, Report: String;
  Code: Integer;
begin
  Clients := SelectedClients();
  if Clients = '' then
    Exit;
  WizardForm.StatusLabel.Caption := CustomMessage('StatusConnect');
  Report := ExpandConstant('{app}\setup-result.html');
  DeleteFile(Report);
  if RunNode(ServerJs() + ' setup --clients ' + Clients + ' --only-detected --yes --report ' + Quote(Report), Code) then
    ConnectExit := Code
  else
    ConnectExit := 1;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    ImportSideloadedPacks();
    ConnectClients();
  end;
end;

function ResultPageExists(): Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\setup-result.html'));
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Msg: String;
begin
  if CurPageID = wpFinished then
  begin
    case ConnectExit of
      0: Msg := CustomMessage('FinishedOk');
      2: Msg := CustomMessage('FinishedPartial');
      -1: Msg := CustomMessage('FinishedSkipped');
    else
      Msg := CustomMessage('FinishedFailed');
    end;
    if PacksFailed <> '' then
      Msg := Msg + #13#10#13#10 + FmtMessage(CustomMessage('PacksFailed'), [PacksFailed]);
    WizardForm.FinishedLabel.Caption := Msg;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and (not UninstallSilent) then
    MsgBox(FmtMessage(CustomMessage('UninstallDone'), [ExpandConstant('{userappdata}\BULC-MCP\ontology')]), mbInformation, MB_OK);
end;
