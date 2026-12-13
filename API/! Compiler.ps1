Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName PresentationFramework

<# ========== 配置區域 ========== #>

$ScriptPath = $PSScriptRoot

# 取得當前路徑下的第一個 Js 檔案作為預設輸入
$firstJsFile = Get-ChildItem -Path $ScriptPath -Filter *.js -File | Select-Object -First 1
$DefaultInput = if ($firstJsFile) { $firstJsFile.FullName } else { $ScriptPath }

# 編譯輸出路徑
$OutputPath = "R:\Compiler.js"

# 編譯模式：Key = 顯示名稱, Value = 命令模板
# {0} = 輸入路徑, {1} = 輸出路徑
$CompileModes = [ordered]@{
    "uglifyjs 美化"                = 'uglifyjs "{0}" -b -o "{1}"'
    "google-closure-compiler 壓縮" = 'google-closure-compiler --language_in ECMASCRIPT_NEXT --language_out ECMASCRIPT_NEXT --js "{0}" --js_output_file "{1}"'
    # terser 的 -o 會對輸出目錄呼叫 mkdir，遇到 R:\ 根目錄會 EPERM，改用 stdout 重導向
    "terser 壓縮"                  = 'terser "{0}" -c passes=2,drop_console,drop_debugger -m --format comments=false > "{1}"'
    "esbuild 壓縮"                 = 'esbuild "{0}" --minify --drop:console --drop:debugger --legal-comments=none --outfile="{1}"'
}

# 依賴更新指令
$UpdateCommand = "npm i -g uglify-js google-closure-compiler terser esbuild"

# 開啟輸出檔的編輯器 (依優先順序)，都找不到時使用記事本
$EditorPaths = @(
    "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe",
    "$env:ProgramFiles\Notepad++\notepad++.exe",
    "${env:ProgramFiles(x86)}\Notepad++\notepad++.exe"
)

# 介面配色
$Theme = @{
    Bg     = "#0B1220"  # 視窗底色
    Panel  = "#111C30"  # 元件底色
    Active = "#12303A"  # 選取底色
    Line   = "#263A5C"  # 邊框
    Text   = "#D6E4FF"  # 主要文字
    Dim    = "#6F85AD"  # 次要文字
    Accent = "#3DF5B0"  # 強調 (磷光綠)
    Cyan   = "#38C8FF"  # 滑鼠懸停 / 焦點
}

<# ========== UI 定義 ========== #>

# 定義 XAML
$Xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="JavaScript Compiler"
        Width="700" SizeToContent="Height" ResizeMode="CanMinimize"
        WindowStartupLocation="CenterScreen"
        Background="{DynamicResource Bg}"
        FontFamily="Consolas, Microsoft JhengHei UI" FontSize="14">
    <Window.Resources>
        <Style TargetType="TextBlock" x:Key="Section">
            <Setter Property="Foreground" Value="{DynamicResource Dim}"/>
            <Setter Property="Margin" Value="0,18,0,8"/>
        </Style>

        <Style TargetType="Button">
            <Setter Property="Background" Value="{DynamicResource Panel}"/>
            <Setter Property="Foreground" Value="{DynamicResource Text}"/>
            <Setter Property="BorderBrush" Value="{DynamicResource Line}"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="FontWeight" Value="Bold"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="Box" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" CornerRadius="3">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="Box" Property="BorderBrush" Value="{DynamicResource Cyan}"/>
                                <Setter TargetName="Box" Property="Opacity" Value="0.85"/>
                            </Trigger>
                            <Trigger Property="IsKeyboardFocused" Value="True">
                                <Setter TargetName="Box" Property="BorderBrush" Value="{DynamicResource Cyan}"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="Box" Property="Opacity" Value="0.6"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style TargetType="RadioButton">
            <Setter Property="Foreground" Value="{DynamicResource Text}"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Height" Value="48"/>
            <Setter Property="Margin" Value="0,0,0,8"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="RadioButton">
                        <Border x:Name="Box" Background="{DynamicResource Panel}" BorderBrush="{DynamicResource Line}" BorderThickness="1" CornerRadius="3" Padding="14,0">
                            <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                                <TextBlock x:Name="Mark" Text="[ ]" Width="42" Foreground="{DynamicResource Dim}"/>
                                <ContentPresenter/>
                            </StackPanel>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="Box" Property="BorderBrush" Value="{DynamicResource Cyan}"/>
                            </Trigger>
                            <Trigger Property="IsKeyboardFocused" Value="True">
                                <Setter TargetName="Box" Property="BorderBrush" Value="{DynamicResource Cyan}"/>
                            </Trigger>
                            <Trigger Property="IsChecked" Value="True">
                                <Setter TargetName="Box" Property="Background" Value="{DynamicResource Active}"/>
                                <Setter TargetName="Box" Property="BorderBrush" Value="{DynamicResource Accent}"/>
                                <Setter TargetName="Mark" Property="Text" Value="[■]"/>
                                <Setter TargetName="Mark" Property="Foreground" Value="{DynamicResource Accent}"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>
    </Window.Resources>

    <StackPanel Margin="24,20,24,20">
        <TextBlock Text="&gt;_ JavaScript Compiler" FontSize="24" FontWeight="Bold" Foreground="{DynamicResource Accent}"/>
        <TextBlock x:Name="OutputText" Margin="0,6,0,0" Foreground="{DynamicResource Dim}"/>

        <!-- 路徑輸入 -->
        <TextBlock Text="// 輸入檔案" Style="{StaticResource Section}"/>
        <DockPanel Height="44">
            <Button x:Name="BrowseButton" DockPanel.Dock="Right" Content="📂" Width="60" Margin="10,0,0,0" FontSize="18"/>
            <Border BorderBrush="{DynamicResource Line}" BorderThickness="1" CornerRadius="3" Background="{DynamicResource Panel}">
                <TextBox x:Name="PathTextBox" Background="Transparent" BorderThickness="0" Margin="8,0" VerticalContentAlignment="Center"
                         Foreground="{DynamicResource Cyan}" CaretBrush="{DynamicResource Accent}" SelectionBrush="{DynamicResource Cyan}"/>
            </Border>
        </DockPanel>

        <Grid>
            <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="150"/>
            </Grid.ColumnDefinitions>

            <!-- 模式選擇 -->
            <StackPanel>
                <TextBlock Text="// 編譯模式" Style="{StaticResource Section}"/>
                <!-- 模式選擇 (由 CompileModes 迴圈產生) -->
                <StackPanel x:Name="ModesPanel"/>
            </StackPanel>

            <!-- 編譯按鈕 -->
            <DockPanel Grid.Column="1" Margin="16,45,0,8" LastChildFill="True">
                <Button x:Name="UpdateButton" DockPanel.Dock="Top" Content="依賴更新" Height="48"/>
                <Button x:Name="CompileButton" Content="▶ 代碼編譯" Margin="0,8,0,0" FontSize="16"
                        Background="{DynamicResource Accent}" Foreground="{DynamicResource Bg}" BorderBrush="{DynamicResource Accent}"/>
            </DockPanel>
        </Grid>

        <Border Margin="0,8,0,0" Padding="0,10,0,0" BorderThickness="0,1,0,0" BorderBrush="{DynamicResource Line}">
            <TextBlock x:Name="StatusText" Text="&gt; 就緒" Foreground="{DynamicResource Dim}" TextTrimming="CharacterEllipsis"/>
        </Border>
    </StackPanel>
</Window>
'@

<# ========== UI 建立 ========== #>

# 使用 StringReader 來讀取 XAML
$xmlReader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($Xaml))
$Window = [Windows.Markup.XamlReader]::Load($xmlReader)

# 套用配色
$brushConverter = [System.Windows.Media.BrushConverter]::new()
foreach ($key in $Theme.Keys) {
    $Window.Resources[$key] = $brushConverter.ConvertFromString($Theme[$key])
}

# 取得具名元件
$Ui = @{}
foreach ($name in "OutputText", "PathTextBox", "BrowseButton", "ModesPanel", "UpdateButton", "CompileButton", "StatusText") {
    $Ui[$name] = $Window.FindName($name)
}

$Ui.PathTextBox.Text = $DefaultInput
$Ui.OutputText.Text = "輸出 → $OutputPath"

# 透過迴圈產生模式按鈕
foreach ($modeName in $CompileModes.Keys) {
    $radio = [System.Windows.Controls.RadioButton]::new()
    $radio.Content = $modeName
    $radio.GroupName = "CompileMode"  # 同群組只能選一個，自動取消先前選擇的項目
    $radio.Add_Checked({ Set-Status "已選擇：$($this.Content)" })
    [void]$Ui.ModesPanel.Children.Add($radio)
}

<# ========== 後端操作 ========== #>

function Set-Status {
    param([string]$Text)

    $Ui.StatusText.Text = "> $Text"
    # 讓畫面先刷新，避免後續指令阻塞時看不到狀態
    $Window.Dispatcher.Invoke([Action] {}, [System.Windows.Threading.DispatcherPriority]::Background)
}

function Show-Message {
    param(
        [string]$Message,
        [string]$Title,
        [System.Windows.Forms.MessageBoxIcon]$Icon = "Error"
    )

    [void][System.Windows.Forms.MessageBox]::Show($Message, $Title, "OK", $Icon)
}

function Get-TextTail {
    param([string]$Text, [int]$MaxLength)

    if ($Text.Length -le $MaxLength) { return $Text }
    return $Text.Substring($Text.Length - $MaxLength)
}

function Select-InputFile {
    $fileDialog = New-Object System.Windows.Forms.OpenFileDialog
    try {
        $fileDialog.InitialDirectory = $ScriptPath
        $fileDialog.Title = "選擇文件"
        $fileDialog.Filter = "JavaScript (*.js)|*.js"

        if ($fileDialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
            $Ui.PathTextBox.Text = $fileDialog.FileName
        }
    }
    finally {
        $fileDialog.Dispose()
    }
}

function Invoke-ShellCommand {
    param([string]$Command, [string]$Status)

    Set-Status $Status
    Write-Host "執行: $Command" -ForegroundColor DarkCyan

    try {
        [System.Windows.Input.Mouse]::OverrideCursor = [System.Windows.Input.Cursors]::Wait
        # 逐行轉成字串，避免 stderr 被包裝成 PowerShell 錯誤訊息格式
        $lines = & cmd.exe /d /s /c $Command 2>&1 | ForEach-Object { "$_" }
        $exitCode = $LASTEXITCODE
    }
    finally {
        [System.Windows.Input.Mouse]::OverrideCursor = $null
    }

    $text = ($lines -join "`n").Trim()
    if ($text) { Write-Host $text }

    return [pscustomobject]@{
        ExitCode = $exitCode
        Output   = $text
    }
}

function Open-OutputFile {
    param([string]$FilePath)

    # 不使用 .js 的系統關聯，避免被 node.exe 當成腳本執行
    $editor = $EditorPaths |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
    Select-Object -First 1
    if (-not $editor) { $editor = "notepad.exe" }

    try {
        Start-Process -FilePath $editor -ArgumentList "`"$FilePath`"" -ErrorAction Stop
    }
    catch {
        Show-Message "無法開啟輸出檔：`n$FilePath`n`n$($_.Exception.Message)" "開啟失敗" "Warning"
    }
}

function Update-Dependency {
    $result = Invoke-ShellCommand -Command $UpdateCommand -Status "依賴更新中..."

    if ($result.ExitCode -ne 0) {
        Set-Status "依賴更新失敗"
        Show-Message "依賴項目更新失敗 (ExitCode: $($result.ExitCode))`n`n$(Get-TextTail $result.Output 1200)" "更新失敗"
        return
    }

    Set-Status "依賴項目已更新"
    Show-Message "依賴項目已更新" "更新完成" "Information"
}

function Start-Compile {
    $selected = $Ui.ModesPanel.Children | Where-Object { $_.IsChecked } | Select-Object -First 1
    if (-not $selected) {
        Show-Message "需要選擇編譯模式" "未選擇模式"
        return
    }

    $inputPath = $Ui.PathTextBox.Text
    if ([string]::IsNullOrWhiteSpace($inputPath) -or -not (Test-Path -LiteralPath $inputPath -PathType Leaf)) {
        Show-Message "確認輸入的文件路徑是否正確" "錯誤編譯路徑"
        return
    }

    if ([System.IO.Path]::GetFullPath($inputPath) -eq [System.IO.Path]::GetFullPath($OutputPath)) {
        Show-Message "輸出路徑不能和輸入路徑相同" "錯誤輸出路徑"
        return
    }

    $outputDir = [System.IO.Path]::GetDirectoryName($OutputPath)
    if ($outputDir -and -not (Test-Path -LiteralPath $outputDir)) {
        New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
    }

    # 先刪除舊輸出，避免編譯失敗時開啟到上一次的舊檔
    Remove-Item -LiteralPath $OutputPath -Force -ErrorAction SilentlyContinue

    $command = $CompileModes[$selected.Content] -f $inputPath, $OutputPath
    $result = Invoke-ShellCommand -Command $command -Status "編譯中：$($selected.Content) ..."

    if ($result.ExitCode -ne 0) {
        Set-Status "編譯失敗 (ExitCode: $($result.ExitCode))"
        Show-Message "編譯失敗 (ExitCode: $($result.ExitCode))`n`n$command`n`n$(Get-TextTail $result.Output 1500)" "編譯失敗"
        return
    }

    if (-not (Test-Path -LiteralPath $OutputPath -PathType Leaf)) {
        Set-Status "找不到輸出檔"
        Show-Message "編譯指令已結束，但找不到輸出檔：`n$OutputPath" "找不到輸出檔"
        return
    }

    $inputSize = (Get-Item -LiteralPath $inputPath).Length
    $outputSize = (Get-Item -LiteralPath $OutputPath).Length
    $change = if ($inputSize -gt 0) { [math]::Round((1 - $outputSize / $inputSize) * 100, 1) } else { 0 }
    $changeText = if ($change -ge 0) { "減少 $change%" } else { "增加 $([math]::Abs($change))%" }
    $summary = "$([math]::Round($inputSize / 1KB, 1)) KB → $([math]::Round($outputSize / 1KB, 1)) KB ($changeText)"

    Set-Status "編譯完成：$summary"
    Show-Message "編譯完成`n`n$summary" "編譯完成" "Information"
    Open-OutputFile -FilePath $OutputPath
}

<# ========== 事件綁定 ========== #>

# 路徑選擇按鈕
$Ui.BrowseButton.Add_Click({ Select-InputFile })

# 依賴更新
$Ui.UpdateButton.Add_Click({ Update-Dependency })

# 編譯按鈕
$Ui.CompileButton.Add_Click({
        try {
            Start-Compile
        }
        catch {
            Set-Status "發生錯誤"
            Show-Message $_.Exception.Message "編譯失敗"
        }
    })

<# =========================== #>

try {
    [void]$Window.ShowDialog() # 顯示窗口
}
finally {
    $Window.Close() # 釋放窗口資源
}