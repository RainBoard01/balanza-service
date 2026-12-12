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
#include "staging\version.iss"
#define MyAppPublisher "Dipromar"
#define MyAppURL "https://dipromar.cl"
#define MyAppExeName "node.exe"
#define ServiceName "BalanzaService"
; SHA-256 del ayudante tal como se empaqueta; el desinstalador lo exige antes de ejecutarlo con privilegios
#define LifecycleSha256 GetSHA256OfFile(SourcePath + "service-lifecycle.ps1")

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
Source: "service-lifecycle.ps1"; DestDir: "{app}"; Flags: ignoreversion
; Copia solo para ExtractTemporaryFile durante la instalación (no se instala)
Source: "service-lifecycle.ps1"; Flags: dontcopy
; Node.js y NSSM
Source: "staging\node.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "staging\nssm.exe"; DestDir: "{app}"; Flags: ignoreversion

; Aplicación
Source: "staging\app\*"; DestDir: "{app}\app"; Excludes: "\config.json"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "staging\app\config.json"; DestDir: "{app}\app"; Flags: onlyifdoesntexist; Check: IsFreshInstall

; Scripts auxiliares
Source: "staging\ver-logs.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "reiniciar-servicio.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "staging\test-manual.cmd"; DestDir: "{app}"; Flags: ignoreversion

; Config wizard (si existe)
Source: "staging\config-wizard.html"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

[Dirs]
; Heredar permisos en instalaciones nuevas; conservar las ACL de la estación.
Name: "{app}\logs"

[Icons]
; Menú de inicio
Name: "{group}\Configurar {#MyAppName}"; Filename: "{app}\app\config.json"
Name: "{group}\Ver Logs"; Filename: "{app}\ver-logs.cmd"
Name: "{group}\Reiniciar Servicio"; Filename: "{app}\reiniciar-servicio.cmd"
Name: "{group}\Desinstalar {#MyAppName}"; Filename: "{uninstallexe}"

[Run]
; Abrir config wizard después de instalar (opcional)
Filename: "{app}\config-wizard.html"; Description: "{cm:ConfigurePort}"; Flags: postinstall nowait skipifsilent skipifdoesntexist shellexec unchecked; Check: IsFreshInstall

; Tras el Prepare (servicio detenido, copia de binarios hecha) y antes de copiar archivos (Inno procesa
; InstallDelete al iniciar la instalacion, despues de PrepareToInstall): sin restos de modulos antiguos.
[InstallDelete]
Type: filesandordirs; Name: "{app}\app\src"; Check: IsPrepared
Type: filesandordirs; Name: "{app}\app\node_modules"; Check: IsPrepared

[UninstallDelete]
; Eliminar logs al desinstalar
Type: filesandordirs; Name: "{app}\logs"

[Code]
var
  FreshInstall: Boolean;
  Prepared: Boolean;   // servicio detenido por Prepare
  Completed: Boolean;  // instalacion terminada con el servicio iniciado

function IsFreshInstall(): Boolean;
begin
  Result := FreshInstall;
end;

function IsPrepared(): Boolean;
begin
  Result := Prepared;
end;

function LifecycleLog(): String;
begin
  Result := ExpandConstant('{tmp}\service-lifecycle.log');
end;

function RunLifecycle(Phase: String): Integer;
var
  Script: String;
  Code: Integer;
begin
  Result := -1;
  if IsUninstaller then
  begin
    Script := ExpandConstant('{app}\service-lifecycle.ps1');
    try
      if not SameText(GetSHA256OfFile(Script), '{#LifecycleSha256}') then
      begin
        Result := 31;
        Exit;
      end;
    except
      Result := 31;
      Exit;
    end;
  end
  else
    Script := ExpandConstant('{tmp}\service-lifecycle.ps1');
  if Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + Script +
      '" -Phase ' + Phase + ' -Root "' + ExpandConstant('{app}') + '" -LogPath "' + LifecycleLog() + '"',
      '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := Code;
  // Una actualizacion ya revertida (o que no pudo revertirse) no se repite en DeinitializeSetup.
  if (Phase = 'Upgrade') and ((Result = 29) or (Result = 30)) then
    Prepared := False;
end;

// Mensaje por clase de fallo; la ultima linea del registro (solo ruta y SID) indica el detalle.
function LifecycleMessage(Code: Integer): String;
var
  Lines: TArrayOfString;
begin
  case Code of
    20: Result := 'Los permisos de la carpeta de instalacion permiten modificar archivos a cuentas no confiables.';
    21: Result := 'La carpeta de instalacion o su contenido incluye un enlace (junction o enlace simbolico) o un enlace fisico (hard link). Para listar los enlaces fisicos de un archivo use: fsutil hardlink list <archivo>.';
    22: Result := 'La carpeta elegida no coincide con la instalacion registrada de BalanzaService, o el registro no se pudo leer. Use la carpeta original.';
    23: Result := 'No se pudo determinar el estado de BalanzaService.';
    24: Result := 'BalanzaService no cambio de estado en 30 segundos.';
    25: Result := 'No se pudieron aplicar o verificar los permisos seguros. Se restauraron los permisos originales y el servicio no se modifico.';
    26: Result := 'Fallo la aplicacion de permisos y tambien su restauracion. Restaure con icacls desde la copia en %ProgramData%\BalanzaService-backup (docs/installer-upgrade.md).';
    27: Result := 'No se pudo guardar la copia de permisos en %ProgramData%\BalanzaService-backup. No se modifico nada.';
    28: Result := 'La carpeta ya existe, no esta vacia y no hay servicio registrado. Elija una carpeta vacia o inexistente.';
    29: Result := 'La actualizacion no pudo iniciar el servicio o este no se mantuvo estable (reinicios del proceso o puerto sin respuesta durante 20 segundos). Se restauro la version anterior y el servicio esta en ejecucion.';
    30: Result := 'La actualizacion fallo y no se pudo restaurar la version anterior. Restaure desde %ProgramData%\BalanzaService-backup\files e inicie BalanzaService (docs/installer-upgrade.md).';
    31: Result := 'El ayudante instalado fue modificado o falta; no se ejecuta con privilegios. Reinstale BalanzaService.';
    32: Result := 'La carpeta de instalacion no puede ser una unidad, un recurso de red ni una carpeta del sistema. Elija una subcarpeta propia, por ejemplo C:\BalanzaService.';
    33: Result := 'No se pudo detener BalanzaService para actualizar. Se volvio a iniciar y esta en ejecucion; no se modificaron archivos y los permisos seguros se conservan. Reintente la instalacion.';
    34: Result := 'No se pudo detener BalanzaService para actualizar y tampoco se pudo confirmar que este en ejecucion. No se modificaron archivos. Inicie el servicio desde services.msc y reintente (docs/installer-upgrade.md).';
  else
    Result := 'No se pudo completar la operacion sobre BalanzaService.';
  end;
  if LoadStringsFromFile(LifecycleLog(), Lines) and (GetArrayLength(Lines) > 0) then
    Result := Result + #13#10 + Lines[GetArrayLength(Lines) - 1];
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  ExtractTemporaryFile('service-lifecycle.ps1');
  Code := RunLifecycle('Prepare');
  FreshInstall := Code = 10;
  Prepared := Code = 0;
  if FreshInstall or (Code = 0) then
    Result := ''
  else
    Result := LifecycleMessage(Code);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Phase: String;
  Code: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    if FreshInstall then Phase := 'Fresh' else Phase := 'Upgrade';
    Code := RunLifecycle(Phase);
    if Code <> 0 then
      RaiseException(LifecycleMessage(Code));
    Completed := True;
  end;
end;

// Si Prepare detuvo el servicio y la instalacion no termino (error, cancelacion), restaurar y arrancar.
procedure DeinitializeSetup();
var
  Code: Integer;
begin
  if Prepared and not Completed then
  begin
    Code := RunLifecycle('Rollback');
    if (Code <> 0) and not WizardSilent then
      MsgBox(LifecycleMessage(Code), mbError, MB_OK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    Code := RunLifecycle('Uninstall');
    if Code <> 0 then
      RaiseException(LifecycleMessage(Code));
  end;
end;
