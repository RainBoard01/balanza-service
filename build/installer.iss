; installer.iss
; Script de Inno Setup para Balanza Service
; 
; Requisitos:
;   - Inno Setup 6.x: https://jrsoftware.org/isdl.php
;   - Ejecutar build-installer.ps1 primero para preparar los archivos
;
; Compilar:
;   "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" installer.iss

#define MyAppName "Balanza Service"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Dipromar"
#define MyAppURL "https://dipromar.cl"
#define MyAppExeName "node.exe"
#define ServiceName "BalanzaService"

[Setup]
; Identificador único de la aplicación
AppId={{B4L4NZ4-S3RV-D1PR-0M4R-000000000001}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}

; Directorios (ruta sin espacios para evitar problemas con NSSM)
DefaultDirName=C:\BalanzaService
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes

; Privilegios de administrador requeridos
PrivilegesRequired=admin
PrivilegesRequiredOverridesAllowed=

; Salida
OutputDir=..\dist
OutputBaseFilename=BalanzaService-Setup-{#MyAppVersion}

; Compresión
Compression=lzma2/ultra64
SolidCompression=yes
LZMANumBlockThreads=4

; Apariencia
WizardStyle=modern
WizardSizePercent=100

; Desinstalación
UninstallDisplayIcon={app}\app\favicon.ico
UninstallDisplayName={#MyAppName}

; Información adicional
VersionInfoVersion={#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription=Servicio de lectura de balanza por puerto serial
VersionInfoProductName={#MyAppName}

[Languages]
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"

[Messages]
spanish.BeveledLabel=Balanza Service - Dipromar

[CustomMessages]
spanish.InstallingService=Instalando servicio de Windows...
spanish.StartingService=Iniciando servicio...
spanish.ServiceInstalled=Servicio instalado correctamente.
spanish.UninstallingService=Desinstalando servicio...
spanish.ConfigurePort=Configurar puerto serial

[Files]
; Node.js y NSSM
Source: "staging\node.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "staging\nssm.exe"; DestDir: "{app}"; Flags: ignoreversion

; Aplicación
Source: "staging\app\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs

; Scripts auxiliares
Source: "staging\ver-logs.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "staging\reiniciar-servicio.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "staging\test-manual.cmd"; DestDir: "{app}"; Flags: ignoreversion

; Config wizard (si existe)
Source: "staging\config-wizard.html"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

[Dirs]
; Carpeta de logs con permisos de escritura
Name: "{app}\logs"; Permissions: everyone-full

[Icons]
; Menú de inicio
Name: "{group}\Configurar {#MyAppName}"; Filename: "{app}\app\config.json"
Name: "{group}\Ver Logs"; Filename: "{app}\ver-logs.cmd"
Name: "{group}\Reiniciar Servicio"; Filename: "{app}\reiniciar-servicio.cmd"
Name: "{group}\Desinstalar {#MyAppName}"; Filename: "{uninstallexe}"

[Run]
; Instalar servicio con NSSM (separando aplicación y argumentos para manejar rutas con espacios)
Filename: "{app}\nssm.exe"; Parameters: "install {#ServiceName} ""{app}\node.exe"""; Flags: runhidden waituntilterminated; StatusMsg: "{cm:InstallingService}"
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} AppParameters ""{app}\app\src\index.js"""; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} AppDirectory ""{app}\app"""; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} DisplayName ""Balanza Service - Dipromar"""; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} Description ""Servicio de lectura de balanza por puerto serial para WebApp Dipromar"""; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} Start SERVICE_AUTO_START"; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} AppStdout ""{app}\logs\service.log"""; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} AppStderr ""{app}\logs\error.log"""; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} AppRotateFiles 1"; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "set {#ServiceName} AppRotateBytes 1048576"; Flags: runhidden waituntilterminated

; Iniciar servicio
Filename: "{app}\nssm.exe"; Parameters: "start {#ServiceName}"; Flags: runhidden waituntilterminated; StatusMsg: "{cm:StartingService}"

; Abrir config wizard después de instalar (opcional)
Filename: "{app}\config-wizard.html"; Description: "{cm:ConfigurePort}"; Flags: postinstall nowait skipifsilent skipifdoesntexist shellexec unchecked

[UninstallRun]
; Detener y eliminar servicio al desinstalar
Filename: "{app}\nssm.exe"; Parameters: "stop {#ServiceName}"; Flags: runhidden waituntilterminated
Filename: "{app}\nssm.exe"; Parameters: "remove {#ServiceName} confirm"; Flags: runhidden waituntilterminated

[UninstallDelete]
; Eliminar logs al desinstalar
Type: filesandordirs; Name: "{app}\logs"

[Code]
var
  ResultCode: Integer;

// Verificar si el servicio ya existe
function ServiceExists(): Boolean;
var
  Output: AnsiString;
begin
  Result := Exec('sc.exe', 'query {#ServiceName}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := Result and (ResultCode = 0);
end;

// Detener servicio existente antes de instalar
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if ServiceExists() then
  begin
    // Detener servicio existente
    Exec(ExpandConstant('{sys}\sc.exe'), 'stop {#ServiceName}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(2000);
    // Eliminar servicio existente
    Exec(ExpandConstant('{sys}\sc.exe'), 'delete {#ServiceName}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(1000);
  end;
end;

// Mostrar mensaje al finalizar instalación
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    MsgBox(
      'Balanza Service se ha instalado correctamente.' + #13#10 + #13#10 +
      'El servicio WebSocket esta disponible en:' + #13#10 +
      '  ws://127.0.0.1:3333' + #13#10 + #13#10 +
      'Para cambiar el puerto COM de la balanza:' + #13#10 +
      '  1. Edite el archivo config.json en la carpeta de instalacion' + #13#10 +
      '  2. Reinicie el servicio desde el menu de inicio' + #13#10 + #13#10 +
      'El servicio se iniciara automaticamente con Windows.',
      mbInformation, MB_OK
    );
  end;
end;

// Verificar servicio al desinstalar
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
  begin
    MsgBox(
      'Balanza Service se ha desinstalado correctamente.' + #13#10 + #13#10 +
      'El servicio de Windows ha sido eliminado.',
      mbInformation, MB_OK
    );
  end;
end;

