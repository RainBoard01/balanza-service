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
; La configuracion por defecto se instala por nombre y solo en instalacion nueva; staging\app nunca contiene config.json.
Source: "staging\config.default.json"; DestDir: "{app}\app"; DestName: "config.json"; Flags: onlyifdoesntexist; Check: IsFreshInstall

; Scripts auxiliares
Source: "staging\ver-logs.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "reiniciar-servicio.cmd"; DestDir: "{app}"; Flags: ignoreversion
; Lanzador de Configurar y Reiniciar: verifica el hash del ayudante contra el manifiesto y pide permiso de administrador (U1c)
Source: "lanzador.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "staging\test-manual.cmd"; DestDir: "{app}"; Flags: ignoreversion

; Config wizard (si existe)
Source: "staging\config-wizard.html"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

[Dirs]
; Heredar permisos en instalaciones nuevas; conservar las ACL de la estación.
Name: "{app}\logs"

[Icons]
; Menú de inicio. Configurar y Reiniciar pasan por el lanzador de la carpeta protegida, que pide permiso de administrador.
Name: "{group}\Configurar {#MyAppName}"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\lanzador.ps1"" -Accion Configurar"
Name: "{group}\Ver Logs"; Filename: "{app}\ver-logs.cmd"
Name: "{group}\Reiniciar Servicio"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\lanzador.ps1"" -Accion Reiniciar"
; T8b: entrega el codigo de vinculacion del agente de impresion (lo escribe un administrador en la ventana elevada)
Name: "{group}\Vincular agente de impresion"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\lanzador.ps1"" -Accion Vincular"
Name: "{group}\Desinstalar {#MyAppName}"; Filename: "{uninstallexe}"

[Run]
; Abrir config wizard después de instalar (opcional)
Filename: "{app}\config-wizard.html"; Description: "{cm:ConfigurePort}"; Flags: postinstall nowait skipifsilent skipifdoesntexist shellexec unchecked; Check: IsFreshInstall

; Solo en la actualizacion en el sitio (Prepare codigo 0: servicio detenido, copia de binarios hecha) y antes de
; copiar archivos (Inno procesa InstallDelete al iniciar la instalacion, despues de PrepareToInstall): sin restos
; de modulos antiguos. Tras una migracion (codigo 11) la carpeta es nueva y no hay nada que borrar.
[InstallDelete]
Type: filesandordirs; Name: "{app}\app\src"; Check: IsInPlacePrepared
Type: filesandordirs; Name: "{app}\app\node_modules"; Check: IsInPlacePrepared

[UninstallDelete]
; Eliminar logs al desinstalar
Type: filesandordirs; Name: "{app}\logs"
; El manifiesto del lanzador lo escribe WriteLauncherManifest, no la seccion de archivos
Type: files; Name: "{app}\lanzador-manifiesto.txt"

[Code]
var
  FreshInstall: Boolean;
  Prepared: Boolean;   // servicio detenido por Prepare
  Migrated: Boolean;   // Prepare movio la carpeta anterior y creo una nueva (codigo 11)
  Completed: Boolean;  // instalacion terminada con el servicio iniciado

function IsFreshInstall(): Boolean;
begin
  Result := FreshInstall;
end;

function IsInPlacePrepared(): Boolean;
begin
  Result := Prepared and not Migrated;
end;

function LifecycleLog(): String;
begin
  Result := ExpandConstant('{tmp}\service-lifecycle.log');
end;

// La carpeta forma parte de la linea de comandos elevada: sin comillas, % ni caracteres de control.
function IsSafeAppDir(): Boolean;
var
  Dir: String;
  I: Integer;
begin
  Dir := ExpandConstant('{app}');
  Result := Dir <> '';
  for I := 1 to Length(Dir) do
    if (Dir[I] = '"') or (Dir[I] = '%') or (Ord(Dir[I]) < 32) then Result := False;
end;

function RunLifecycle(Phase: String): Integer;
var
  Script: String;
  Code: Integer;
begin
  Result := -1;
  if not IsSafeAppDir() then
  begin
    Result := 39;
    Exit;
  end;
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
  if (Phase = 'Upgrade') and ((Result = 29) or (Result = 30) or (Result = 40) or (Result = 41) or (Result = 43)) then
    Prepared := False;
end;

// Solo las lineas del registro con la forma LC<codigo> <detalle> (ruta y SID) se muestran.
function IsLifecycleLine(Line: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  if Copy(Line, 1, 2) <> 'LC' then Exit;
  I := 3;
  while I <= Length(Line) do
  begin
    if (Line[I] < '0') or (Line[I] > '9') then Break;
    I := I + 1;
  end;
  if (I > 3) and (I <= Length(Line)) then Result := Line[I] = ' ';
end;

// Mensaje por clase de fallo; la ultima linea del registro, si es LC<codigo> <detalle>, indica el detalle.
function LifecycleMessage(Code: Integer): String;
var
  Lines: TArrayOfString;
begin
  case Code of
    20: Result := 'Los permisos de la carpeta de instalacion permiten modificar archivos a cuentas no confiables. Si la ruta indicada es la carpeta de respaldo %ProgramData%\BalanzaService-backup, un administrador debe renombrarla o eliminarla y repetir la instalacion.';
    21: Result := 'La carpeta de instalacion o su contenido incluye un enlace (junction o enlace simbolico) o un enlace fisico (hard link), o la ruta no se resuelve a si misma. Para listar los enlaces fisicos de un archivo use: fsutil hardlink list <archivo>.';
    22: Result := 'La carpeta elegida no coincide con la instalacion registrada de BalanzaService, o el registro no se pudo leer. Use la carpeta original.';
    23: Result := 'No se pudo determinar el estado de BalanzaService.';
    24: Result := 'BalanzaService no cambio de estado en 30 segundos.';
    25: Result := 'No se pudo crear la carpeta de instalacion protegida (ya existia o no hubo permiso). No se modifico el servicio.';
    27: Result := 'No se pudo preparar la carpeta protegida %ProgramData%\BalanzaService-backup ni la copia de binarios. No se modifico nada. Si %ProgramData%\BalanzaService-backup ya existia y no es segura, un administrador debe renombrarla o eliminarla y repetir la instalacion.';
    28: Result := 'La carpeta ya existe, no esta vacia y no hay servicio registrado. Elija una carpeta vacia o inexistente.';
    29: Result := 'La actualizacion no pudo iniciar el servicio o este no se mantuvo estable (reinicios del proceso o puerto sin respuesta durante 20 segundos). Se restauro la version anterior y el servicio esta en ejecucion.';
    30: Result := 'La actualizacion fallo y no se pudo restaurar la version anterior. Por seguridad BalanzaService se deshabilito y no se inicio (si el registro indica DISABLE FAILED, deshabilitelo en services.msc). Un administrador debe revisar la carpeta de instalacion y las carpetas con sufijo .old-<id> o .new-<id>, renombrar la que no sea la instalacion original y volver a ejecutar el instalador; el estado esta en %ProgramData%\BalanzaService-backup\intent.txt (docs/installer-upgrade.md).';
    31: Result := 'El ayudante instalado fue modificado o falta; no se ejecuta con privilegios. Reinstale BalanzaService.';
    32: Result := 'La carpeta de instalacion no puede ser una unidad, un recurso de red ni una carpeta del sistema. Elija una subcarpeta propia, por ejemplo C:\BalanzaService.';
    33: Result := 'No se pudo detener BalanzaService para actualizar. Se volvio a iniciar y esta en ejecucion; no se movio ni modifico nada. Reintente la instalacion.';
    34: Result := 'No se pudo detener BalanzaService para actualizar y tampoco se pudo confirmar que este en ejecucion. No se modifico nada. Inicie el servicio desde services.msc y reintente (docs/installer-upgrade.md).';
    35: Result := 'La carpeta de instalacion esta en uso y no se pudo mover: cierre ventanas o programas que usan la carpeta (Explorador de archivos, simbolo del sistema, editores) y reintente. No se modifico nada y el servicio esta en ejecucion.';
    36: Result := 'Otra carpeta ocupo el nombre de la instalacion durante la migracion. Se restauro la instalacion anterior y el servicio esta en ejecucion; la carpeta ajena se conservo con sufijo .new-<id> (docs/installer-upgrade.md).';
    37: Result := 'config.json falta o no es seguro (enlace, enlace fisico, mas de 64 KiB, JSON invalido o abierto para escritura). No se modifico nada.';
    38: Result := 'La migracion fallo despues de mover la carpeta. Se restauro la instalacion anterior y el servicio esta en ejecucion.';
    39: Result := 'La carpeta de instalacion contiene comillas, % o caracteres de control, que no se admiten. Elija otra carpeta.';
    40: Result := 'La actualizacion fallo y se restauro la version anterior, pero el servicio no confirmo el arranque a tiempo o esta lento. El inicio automatico se conserva; revise BalanzaService en services.msc y los registros.';
    41: Result := 'La actualizacion fallo y no se pudo restaurar la version anterior (falta la carpeta .old-<id>); se conserva la version nueva, que el ayudante creo y verifico, y el servicio esta en ejecucion. Revise el estado de BalanzaService y %ProgramData%\BalanzaService-backup\intent.txt.';
    42: Result := 'No se pudo restaurar la version anterior de una actualizacion interrumpida. Por seguridad el inicio de BalanzaService se deshabilito, pero el servicio sigue en ejecucion. Un administrador debe revisar la carpeta de instalacion y las carpetas .old-<id> o .new-<id> y volver a ejecutar el instalador (docs/installer-upgrade.md).';
    43: Result := 'La actualizacion fallo y no se pudo restaurar la version anterior (falta la carpeta .old-<id>); se conserva la version nueva, pero el servicio NO esta en ejecucion. Revise BalanzaService en services.msc, inicielo si corresponde y consulte %ProgramData%\BalanzaService-backup\intent.txt.';
    44: Result := 'ATENCION: no se pudo restaurar la version anterior, BalanzaService sigue en ejecucion desde una carpeta no verificada y NO se pudo deshabilitar su inicio. Un administrador debe actuar de inmediato: detener y deshabilitar el servicio en services.msc y revisar la carpeta de instalacion y las carpetas .old-<id> o .new-<id> (docs/installer-upgrade.md).';
  else
    Result := 'No se pudo completar la operacion sobre BalanzaService.';
  end;
  if LoadStringsFromFile(LifecycleLog(), Lines) and (GetArrayLength(Lines) > 0) then
    if IsLifecycleLine(Lines[GetArrayLength(Lines) - 1]) then
      Result := Result + #13#10 + Lines[GetArrayLength(Lines) - 1];
end;

// Manifiesto del lanzador en la carpeta protegida: hash del ayudante calculado al compilar (mismo valor que exige el desinstalador).
// Se escribe antes de la fase Fresh/Upgrade; si la actualizacion se revierte en el sitio, el ayudante restaurado no coincide
// y el lanzador se niega hasta reinstalar (falla cerrado).
function WriteLauncherManifest(): Boolean;
begin
  Result := SaveStringToFile(ExpandConstant('{app}\lanzador-manifiesto.txt'),
    'service-lifecycle.ps1={#LifecycleSha256}' + #13#10, False);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  ExtractTemporaryFile('service-lifecycle.ps1');
  Code := RunLifecycle('Prepare');
  FreshInstall := Code = 10;
  Migrated := Code = 11;
  Prepared := (Code = 0) or Migrated;
  if FreshInstall or Prepared then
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
    if not WriteLauncherManifest() then
      RaiseException('No se pudo escribir el manifiesto del lanzador (lanzador-manifiesto.txt) en la carpeta de instalacion.');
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
