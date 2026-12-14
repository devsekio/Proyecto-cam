Option Explicit

Dim fso, shell, dir, nodeExe, appUrl, healthUrl, browserExe, i, exitCode

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = dir

appUrl = "http://localhost:3000/control"
healthUrl = "http://127.0.0.1:3000/api/health"

' 1. Localizar Node.js en esta PC
nodeExe = FindNodeExe()
If nodeExe = "" Then
  MsgBox "No se encontro Node.js en esta PC." & vbCrLf & vbCrLf & _
         "Instala Node.js LTS desde https://nodejs.org y vuelve a abrir Proyecto-Cam.", _
         vbExclamation, "Proyecto-Cam"
  WScript.Quit 1
End If

' 2. Si es una PC nueva sin node_modules, instalar dependencias automaticamente
If Not fso.FolderExists(dir & "\node_modules") Then
  exitCode = shell.Run("cmd /c title Proyecto-Cam - Configuracion inicial en esta PC && " & _
                       "echo [Proyecto-Cam] Preparando dependencias por primera vez... && " & _
                       "npm install", 1, True)
  If exitCode <> 0 Or Not fso.FolderExists(dir & "\node_modules") Then
    MsgBox "No se pudieron instalar las dependencias automaticamente." & vbCrLf & _
           "Verifica tu conexion a internet o ejecuta 'npm install' en la carpeta.", _
           vbCritical, "Proyecto-Cam"
    WScript.Quit 1
  End If
End If

' 3. Compilar solo si faltara la carpeta dist/
If Not fso.FileExists(dir & "\dist\server\index.js") Or Not fso.FileExists(dir & "\dist\web\index.html") Then
  exitCode = shell.Run("cmd /c title Proyecto-Cam - Compilando && " & _
                       "echo [Proyecto-Cam] Compilando aplicacion... && " & _
                       "npm run build", 1, True)
  If exitCode <> 0 Then
    MsgBox "Ocurrio un error al compilar Proyecto-Cam.", vbCritical, "Proyecto-Cam"
    WScript.Quit 1
  End If
End If

' 4. Iniciar el servidor en segundo plano (100% oculto, sin ventana de terminal) si aun no esta activo
If Not IsServerReady(healthUrl) Then
  shell.Run """" & nodeExe & """ """ & dir & "\dist\server\index.js""", 0, False
  For i = 1 To 50
    WScript.Sleep 150
    If IsServerReady(healthUrl) Then Exit For
  Next
  If Not IsServerReady(healthUrl) Then
    MsgBox "No se pudo iniciar el servidor local de Proyecto-Cam en el puerto 3000." & vbCrLf & vbCrLf & _
           "Verifica que los puertos 3000 y 3443 no esten ocupados o ejecuta 'npm start' en una terminal para ver el detalle.", _
           vbCritical, "Proyecto-Cam"
    WScript.Quit 1
  End If
End If

' 5. Abrir directamente en Modo Aplicacion independiente (Brave -> Chrome -> Edge)
browserExe = FindAppBrowser()
If browserExe <> "" Then
  shell.Run """" & browserExe & """ --app=" & appUrl & " --window-size=1180,820 --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows", 1, False
Else
  shell.Run appUrl, 1, False
End If

WScript.Quit 0


' --- Funciones auxiliares ---

Function IsServerReady(url)
  IsServerReady = False
  On Error Resume Next
  Dim http, statusCode
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  If Err.Number <> 0 Then
    Err.Clear
    On Error GoTo 0
    Exit Function
  End If
  http.SetTimeouts 400, 400, 400, 400
  http.Open "GET", url, False
  http.Send
  If Err.Number = 0 Then
    statusCode = http.Status
    If Err.Number = 0 Then
      If statusCode = 200 Then
        IsServerReady = True
      End If
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function

Function FindNodeExe()
  Dim pf, pfx86, localApp, candidates, candidate
  pf = shell.ExpandEnvironmentStrings("%ProgramFiles%")
  pfx86 = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%")
  localApp = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")

  candidates = Array( _
    pf & "\nodejs\node.exe", _
    pfx86 & "\nodejs\node.exe", _
    localApp & "\Programs\nodejs\node.exe" _
  )

  For Each candidate In candidates
    If fso.FileExists(candidate) Then
      FindNodeExe = candidate
      Exit Function
    End If
  Next

  If shell.Run("cmd /c where node >nul 2>&1", 0, True) = 0 Then
    FindNodeExe = "node"
    Exit Function
  End If

  FindNodeExe = ""
End Function

Function ReadRegPath(regKey)
  On Error Resume Next
  Dim val
  val = ""
  val = shell.RegRead(regKey)
  Err.Clear
  On Error GoTo 0
  If val <> "" And fso.FileExists(val) Then
    ReadRegPath = val
  Else
    ReadRegPath = ""
  End If
End Function

Function FindAppBrowser()
  Dim pf, pfx86, localApp, regKeys, rk, found, paths, p

  regKeys = Array( _
    "HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\brave.exe\", _
    "HKLM\Software\Microsoft\Windows\CurrentVersion\App Paths\brave.exe\", _
    "HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe\", _
    "HKLM\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe\", _
    "HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe\", _
    "HKLM\Software\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe\" _
  )

  For Each rk In regKeys
    found = ReadRegPath(rk)
    If found <> "" Then
      FindAppBrowser = found
      Exit Function
    End If
  Next

  pf = shell.ExpandEnvironmentStrings("%ProgramFiles%")
  pfx86 = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%")
  localApp = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")

  paths = Array( _
    pf & "\BraveSoftware\Brave-Browser\Application\brave.exe", _
    pfx86 & "\BraveSoftware\Brave-Browser\Application\brave.exe", _
    localApp & "\BraveSoftware\Brave-Browser\Application\brave.exe", _
    pf & "\Google\Chrome\Application\chrome.exe", _
    pfx86 & "\Google\Chrome\Application\chrome.exe", _
    localApp & "\Google\Chrome\Application\chrome.exe", _
    pfx86 & "\Microsoft\Edge\Application\msedge.exe", _
    pf & "\Microsoft\Edge\Application\msedge.exe" _
  )

  For Each p In paths
    If fso.FileExists(p) Then
      FindAppBrowser = p
      Exit Function
    End If
  Next

  FindAppBrowser = ""
End Function
