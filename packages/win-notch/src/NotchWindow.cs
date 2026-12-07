using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using System.Windows.Threading;
using WinForms = System.Windows.Forms;

namespace AgentHubNotch
{
    public class NotchWindow : Window
    {
        // Ultra-slim collapsed dimensions
        private const double HorizPillWidthIdle = 98.0;
        private const double HorizPillWidthActive = 126.0;
        private const double HorizPillHeight = 24.0;

        private const double VertPillWidth = 26.0;
        private const double VertPillHeightIdle = 74.0;
        private const double VertPillHeightActive = 94.0;

        private const double ExpandedWidth = 424.0;
        private const double ExpandedHeight = 532.0;
        private const double IdleOpacity = 0.80;

        // Crisp Windows 11 typography (clean Chinese + tabular mono numerals)
        private static readonly System.Windows.Media.FontFamily UiFont =
            new System.Windows.Media.FontFamily("Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI");
        private static readonly System.Windows.Media.FontFamily MonoFont =
            new System.Windows.Media.FontFamily("Cascadia Mono, Consolas, Segoe UI");

        private readonly HubClient _client;
        private NotchSettings _settings;

        private bool _isExpanded;
        private bool _manuallyHidden;
        private bool _fullscreenHidden;
        private DateTime _expandedAtUtc = DateTime.MinValue;
        private bool _contextMenuOpen;

        private string _activeTab = "inbox";
        private string _selectedBucket;

        // Free 2D drag state
        private bool _pointerDown;
        private bool _isDragging;
        private System.Windows.Point _dragStartScreen;
        private double _dragStartWinLeft;
        private double _dragStartWinTop;
        private double _currentPillW = HorizPillWidthIdle;
        private double _currentPillH = HorizPillHeight;

        // Root chrome (single crisp border, zero double-border ghosting)
        private Border _shellBorder;
        private Grid _rootGrid;
        private Grid _collapsedView;
        private Grid _expandedView;

        // Collapsed dynamic elements
        private Border _accentLine;
        private StackPanel _collapsedContent;
        private Ellipse _notchDotRing;
        private Ellipse _notchDot;
        private ContentControl _notchGlyphHost;
        private TextBlock _notchCountText;
        private TextBlock _notchSubDot;

        // Expanded elements
        private Ellipse _headerDot;
        private Button _tabInboxBtn;
        private Button _tabDigestBtn;
        private Grid _inboxPanel;
        private Grid _digestPanel;
        private UniformGrid _kpiGrid;
        private StackPanel _runtimeStrip;
        private StackPanel _bulkActionsPanel;
        private StackPanel _itemsStack;
        private StackPanel _digestStack;
        private Border _toastBanner;
        private TextBlock _toastText;
        private TextBlock _footerLeftText;
        private StackPanel _dockButtonsPanel;
        private DispatcherTimer _toastTimer;
        private DispatcherTimer _fullscreenTimer;

        // Tray icon & caching
        private WinForms.NotifyIcon _trayIcon;
        private IntPtr _currentTrayHIcon = IntPtr.Zero;
        private System.Drawing.Color _lastTrayColor = System.Drawing.Color.Empty;
        private string _lastTrayTooltip;
        private WinForms.ToolStripMenuItem _startupMenuItem;
        private WinForms.ToolStripMenuItem _visibilityMenuItem;

        // Win32 interop
        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOOLWINDOW = 0x00000080;

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr handle);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        public NotchWindow(HubClient client)
        {
            _client = client;
            _settings = NormalizeSettings(_client.LoadSettings());

            Title = "AgentHub_Pro Notch";
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = System.Windows.Media.Brushes.Transparent;
            Topmost = true;
            ShowInTaskbar = false;
            ResizeMode = ResizeMode.NoResize;
            Opacity = IdleOpacity;
            FontFamily = UiFont;

            TextOptions.SetTextFormattingMode(this, TextFormattingMode.Display);
            TextOptions.SetTextRenderingMode(this, TextRenderingMode.ClearType);

            RegisterSlimScrollBarStyle();
            BuildUi();
            SetupTrayIcon();
            ApplyDockVisualChrome(false);
            PositionWindow(false);

            KeyDown += OnWindowKeyDown;
            Deactivated += OnWindowDeactivated;

            _client.SnapshotUpdated += OnSnapshotUpdated;
            _client.DigestUpdated += OnDigestUpdated;
            _client.ToastRequested += OnToastRequested;

            _toastTimer = new DispatcherTimer();
            _toastTimer.Interval = TimeSpan.FromMilliseconds(2600);
            _toastTimer.Tick += delegate
            {
                _toastTimer.Stop();
                _toastBanner.Visibility = Visibility.Collapsed;
            };

            _fullscreenTimer = new DispatcherTimer();
            _fullscreenTimer.Interval = TimeSpan.FromSeconds(2);
            _fullscreenTimer.Tick += CheckFullscreenTick;
            _fullscreenTimer.Start();

            RenderCollapsed(null, false);
        }

        private static NotchSettings NormalizeSettings(NotchSettings s)
        {
            if (s == null) s = new NotchSettings();
            if (s.dockEdge != "top" && s.dockEdge != "right" && s.dockEdge != "left" && s.dockEdge != "bottom")
            {
                s.dockEdge = "top";
            }
            if (double.IsNaN(s.edgeRatio) || s.edgeRatio < 0.04 || s.edgeRatio > 0.96)
            {
                s.edgeRatio = 0.5;
            }
            return s;
        }

        private bool IsVerticalEdge
        {
            get { return _settings.dockEdge == "left" || _settings.dockEdge == "right"; }
        }

        protected override void OnSourceInitialized(EventArgs e)
        {
            base.OnSourceInitialized(e);
            try
            {
                IntPtr hwnd = new WindowInteropHelper(this).Handle;
                int exStyle = GetWindowLong(hwnd, GWL_EXSTYLE);
                SetWindowLong(hwnd, GWL_EXSTYLE, exStyle | WS_EX_TOOLWINDOW);
            }
            catch { }
        }

        private static SolidColorBrush BrushFromHex(string hex)
        {
            System.Windows.Media.Color c = (System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(hex);
            SolidColorBrush b = new SolidColorBrush(c);
            b.Freeze();
            return b;
        }

        private static LinearGradientBrush MakeVerticalGradient(string topHex, string bottomHex)
        {
            LinearGradientBrush g = new LinearGradientBrush();
            g.StartPoint = new System.Windows.Point(0, 0);
            g.EndPoint = new System.Windows.Point(0, 1);
            g.GradientStops.Add(new GradientStop((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(topHex), 0.0));
            g.GradientStops.Add(new GradientStop((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(bottomHex), 1.0));
            g.Freeze();
            return g;
        }

        private static LinearGradientBrush MakeAccentStripBrush(string c1, string c2, string c3, bool vertical)
        {
            LinearGradientBrush g = new LinearGradientBrush();
            g.StartPoint = new System.Windows.Point(0, 0);
            g.EndPoint = vertical ? new System.Windows.Point(0, 1) : new System.Windows.Point(1, 0);
            g.GradientStops.Add(new GradientStop((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(c1), 0.0));
            g.GradientStops.Add(new GradientStop((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(c2), 0.5));
            g.GradientStops.Add(new GradientStop((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(c3), 1.0));
            g.Freeze();
            return g;
        }

        private static System.Windows.Shapes.Path MakeVectorIcon(string geometryData, string colorHex, double size, bool filled)
        {
            System.Windows.Shapes.Path p = new System.Windows.Shapes.Path();
            p.Data = Geometry.Parse(geometryData);
            p.Width = size;
            p.Height = size;
            p.Stretch = Stretch.Uniform;
            p.SnapsToDevicePixels = true;
            if (filled)
            {
                p.Fill = BrushFromHex(colorHex);
            }
            else
            {
                p.Stroke = BrushFromHex(colorHex);
                p.StrokeThickness = 1.45;
                p.StrokeStartLineCap = PenLineCap.Round;
                p.StrokeEndLineCap = PenLineCap.Round;
                p.StrokeLineJoin = PenLineJoin.Round;
            }
            return p;
        }

        private void RegisterSlimScrollBarStyle()
        {
            const string xaml = @"
<Style xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
       xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
       TargetType='{x:Type ScrollBar}'>
  <Setter Property='Width' Value='6'/>
  <Setter Property='MinWidth' Value='6'/>
  <Setter Property='Background' Value='Transparent'/>
  <Setter Property='Template'>
    <Setter.Value>
      <ControlTemplate TargetType='{x:Type ScrollBar}'>
        <Grid Background='Transparent'>
          <Track x:Name='PART_Track' IsDirectionReversed='True'>
            <Track.Thumb>
              <Thumb>
                <Thumb.Template>
                  <ControlTemplate TargetType='{x:Type Thumb}'>
                    <Border x:Name='bar' Background='#2E3446' CornerRadius='2.5' Margin='1,2,1,2'/>
                    <ControlTemplate.Triggers>
                      <Trigger Property='IsMouseOver' Value='True'>
                        <Setter TargetName='bar' Property='Background' Value='#4A536D'/>
                      </Trigger>
                    </ControlTemplate.Triggers>
                  </ControlTemplate>
                </Thumb.Template>
              </Thumb>
            </Track.Thumb>
          </Track>
        </Grid>
      </ControlTemplate>
    </Setter.Value>
  </Setter>
</Style>";
            Style sbStyle = (Style)System.Windows.Markup.XamlReader.Parse(xaml);
            Resources.Add(typeof(ScrollBar), sbStyle);
        }

        private void BuildUi()
        {
            _shellBorder = new Border();
            _shellBorder.Background = MakeVerticalGradient("#F20C0E14", "#F611141E");
            _shellBorder.BorderBrush = BrushFromHex("#282E3F");
            _shellBorder.SnapsToDevicePixels = true;

            _rootGrid = new Grid();
            _shellBorder.Child = _rootGrid;

            BuildCollapsedView();
            BuildExpandedView();

            _rootGrid.Children.Add(_collapsedView);
            _rootGrid.Children.Add(_expandedView);

            Content = _shellBorder;
        }

        private void BuildCollapsedView()
        {
            _collapsedView = new Grid();
            _collapsedView.Cursor = Cursors.Hand;
            _collapsedView.Background = System.Windows.Media.Brushes.Transparent;

            _accentLine = new Border();
            _accentLine.Background = MakeAccentStripBrush("#0038BDF8", "#CC38BDF8", "#0038BDF8", false);
            _accentLine.CornerRadius = new CornerRadius(1);
            _accentLine.IsHitTestVisible = false;
            _collapsedView.Children.Add(_accentLine);

            _collapsedContent = new StackPanel();
            _collapsedContent.Orientation = Orientation.Horizontal;
            _collapsedContent.HorizontalAlignment = HorizontalAlignment.Center;
            _collapsedContent.VerticalAlignment = VerticalAlignment.Center;

            Grid dotHost = new Grid { Width = 14, Height = 14 };
            _notchDotRing = new Ellipse
            {
                Width = 14,
                Height = 14,
                Fill = BrushFromHex("#3334D399"),
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            _notchDot = new Ellipse
            {
                Width = 6.5,
                Height = 6.5,
                Fill = BrushFromHex("#34D399"),
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            dotHost.Children.Add(_notchDotRing);
            dotHost.Children.Add(_notchDot);

            _notchGlyphHost = new ContentControl
            {
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(4, 0, 2, 0)
            };

            _notchCountText = new TextBlock
            {
                Text = "就绪",
                FontFamily = UiFont,
                FontSize = 11,
                FontWeight = FontWeights.SemiBold,
                Foreground = BrushFromHex("#CBD5E1"),
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center
            };

            _notchSubDot = new TextBlock
            {
                Text = "",
                FontFamily = MonoFont,
                FontSize = 10,
                FontWeight = FontWeights.SemiBold,
                Foreground = BrushFromHex("#94A3B8"),
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                Visibility = Visibility.Collapsed
            };

            _collapsedContent.Children.Add(dotHost);
            _collapsedContent.Children.Add(_notchGlyphHost);
            _collapsedContent.Children.Add(_notchCountText);
            _collapsedContent.Children.Add(_notchSubDot);

            _collapsedView.Children.Add(_collapsedContent);

            _collapsedView.MouseEnter += delegate
            {
                if (!_isExpanded)
                {
                    AnimateOpacity(1.0, 110);
                    _shellBorder.Background = MakeVerticalGradient("#FA141824", "#FA181D2C");
                    _shellBorder.BorderBrush = BrushFromHex("#45516D");
                }
            };
            _collapsedView.MouseLeave += delegate
            {
                if (!_isExpanded && !_isDragging)
                {
                    AnimateOpacity(IdleOpacity, 180);
                    _shellBorder.Background = MakeVerticalGradient("#F20C0E14", "#F611141E");
                    _shellBorder.BorderBrush = BrushFromHex("#282E3F");
                }
            };

            _collapsedView.MouseLeftButtonDown += OnNotchMouseDown;
            _collapsedView.MouseMove += OnNotchMouseMove;
            _collapsedView.MouseLeftButtonUp += OnNotchMouseUp;
            _collapsedView.MouseRightButtonUp += OnNotchRightClick;
        }

        private void AnimateOpacity(double target, int durationMs)
        {
            DoubleAnimation anim = new DoubleAnimation(target, new Duration(TimeSpan.FromMilliseconds(durationMs)));
            BeginAnimation(UIElement.OpacityProperty, anim);
        }

        private void ApplyDockVisualChrome(bool expanded)
        {
            string edge = _settings.dockEdge;

            if (expanded)
            {
                CornerRadius cr = new CornerRadius(14);
                Thickness borderTh = new Thickness(1);
                Thickness margin = new Thickness(0);

                if (edge == "top")
                {
                    cr = new CornerRadius(0, 0, 16, 16);
                    borderTh = new Thickness(1, 0, 1, 1);
                }
                else if (edge == "bottom")
                {
                    cr = new CornerRadius(16, 16, 0, 0);
                    borderTh = new Thickness(1, 1, 1, 0);
                }
                else if (edge == "right")
                {
                    cr = new CornerRadius(16, 0, 0, 16);
                    borderTh = new Thickness(1, 1, 0, 1);
                }
                else if (edge == "left")
                {
                    cr = new CornerRadius(0, 16, 16, 0);
                    borderTh = new Thickness(0, 1, 1, 1);
                }

                _shellBorder.Margin = margin;
                _shellBorder.CornerRadius = cr;
                _shellBorder.BorderThickness = borderTh;
                // Rich near-opaque carbon obsidian — zero messy background text bleed!
                _shellBorder.Background = MakeVerticalGradient("#FD0D0F16", "#FD11141E");
                _shellBorder.BorderBrush = BrushFromHex("#2A3042");
                RefreshDockButtonsHighlight();
                return;
            }

            _shellBorder.Margin = new Thickness(0);
            _shellBorder.Background = MakeVerticalGradient("#F20C0E14", "#F611141E");
            _shellBorder.BorderBrush = BrushFromHex("#282E3F");

            if (edge == "top")
            {
                _shellBorder.CornerRadius = new CornerRadius(0, 0, 12, 12);
                _shellBorder.BorderThickness = new Thickness(1, 0, 1, 1);
                _accentLine.Height = 1.5;
                _accentLine.Width = double.NaN;
                _accentLine.HorizontalAlignment = HorizontalAlignment.Stretch;
                _accentLine.VerticalAlignment = VerticalAlignment.Bottom;
                _accentLine.Margin = new Thickness(22, 0, 22, 1);
                _collapsedContent.Orientation = Orientation.Horizontal;
                _collapsedContent.Margin = new Thickness(10, 0, 10, 1);
                _notchGlyphHost.Margin = new Thickness(4, 0, 3, 0);
                _notchCountText.Margin = new Thickness(0);
                _notchSubDot.Margin = new Thickness(5, 0, 0, 0);
            }
            else if (edge == "bottom")
            {
                _shellBorder.CornerRadius = new CornerRadius(12, 12, 0, 0);
                _shellBorder.BorderThickness = new Thickness(1, 1, 1, 0);
                _accentLine.Height = 1.5;
                _accentLine.Width = double.NaN;
                _accentLine.HorizontalAlignment = HorizontalAlignment.Stretch;
                _accentLine.VerticalAlignment = VerticalAlignment.Top;
                _accentLine.Margin = new Thickness(22, 1, 22, 0);
                _collapsedContent.Orientation = Orientation.Horizontal;
                _collapsedContent.Margin = new Thickness(10, 1, 10, 0);
                _notchGlyphHost.Margin = new Thickness(4, 0, 3, 0);
                _notchCountText.Margin = new Thickness(0);
                _notchSubDot.Margin = new Thickness(5, 0, 0, 0);
            }
            else if (edge == "right")
            {
                _shellBorder.CornerRadius = new CornerRadius(12, 0, 0, 12);
                _shellBorder.BorderThickness = new Thickness(1, 1, 0, 1);
                _accentLine.Width = 1.5;
                _accentLine.Height = double.NaN;
                _accentLine.HorizontalAlignment = HorizontalAlignment.Left;
                _accentLine.VerticalAlignment = VerticalAlignment.Stretch;
                _accentLine.Margin = new Thickness(1, 16, 0, 16);
                _collapsedContent.Orientation = Orientation.Vertical;
                _collapsedContent.Margin = new Thickness(1, 8, 0, 8);
                _notchGlyphHost.Margin = new Thickness(0, 4, 0, 2);
                _notchCountText.Margin = new Thickness(0, 1, 0, 0);
                _notchSubDot.Margin = new Thickness(0, 2, 0, 0);
            }
            else // left
            {
                _shellBorder.CornerRadius = new CornerRadius(0, 12, 12, 0);
                _shellBorder.BorderThickness = new Thickness(0, 1, 1, 1);
                _accentLine.Width = 1.5;
                _accentLine.Height = double.NaN;
                _accentLine.HorizontalAlignment = HorizontalAlignment.Right;
                _accentLine.VerticalAlignment = VerticalAlignment.Stretch;
                _accentLine.Margin = new Thickness(0, 16, 1, 16);
                _collapsedContent.Orientation = Orientation.Vertical;
                _collapsedContent.Margin = new Thickness(0, 8, 1, 8);
                _notchGlyphHost.Margin = new Thickness(0, 4, 0, 2);
                _notchCountText.Margin = new Thickness(0, 1, 0, 0);
                _notchSubDot.Margin = new Thickness(0, 2, 0, 0);
            }
        }

        private void BuildExpandedView()
        {
            _expandedView = new Grid();
            _expandedView.Visibility = Visibility.Collapsed;
            _expandedView.RowDefinitions.Add(new RowDefinition { Height = new GridLength(46) });
            _expandedView.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            _expandedView.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            _expandedView.RowDefinitions.Add(new RowDefinition { Height = new GridLength(36) });

            // 1. Sleek Header bar
            Border headerBorder = new Border
            {
                Background = BrushFromHex("#FF0F121B"),
                BorderBrush = BrushFromHex("#1D2230"),
                BorderThickness = new Thickness(0, 0, 0, 1),
                Padding = new Thickness(14, 0, 10, 0)
            };

            Grid headerGrid = new Grid();
            headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            StackPanel titleStack = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            Grid headerDotHost = new Grid { Width = 14, Height = 14, Margin = new Thickness(0, 0, 7, 0) };
            headerDotHost.Children.Add(new Ellipse { Width = 14, Height = 14, Fill = BrushFromHex("#2434D399") });
            _headerDot = new Ellipse { Width = 6.5, Height = 6.5, Fill = BrushFromHex("#34D399") };
            headerDotHost.Children.Add(_headerDot);

            TextBlock titleText = new TextBlock
            {
                Text = "AgentHub",
                FontFamily = UiFont,
                FontWeight = FontWeights.SemiBold,
                FontSize = 13.5,
                Foreground = BrushFromHex("#F1F5F9"),
                VerticalAlignment = VerticalAlignment.Center
            };
            Border proTag = new Border
            {
                Background = BrushFromHex("#18273B"),
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(4.5, 1, 4.5, 1),
                Margin = new Thickness(6, 1, 0, 0),
                VerticalAlignment = VerticalAlignment.Center
            };
            proTag.Child = new TextBlock
            {
                Text = "PRO",
                FontFamily = MonoFont,
                FontSize = 8.5,
                FontWeight = FontWeights.Bold,
                Foreground = BrushFromHex("#56CCF2")
            };
            titleStack.Children.Add(headerDotHost);
            titleStack.Children.Add(titleText);
            titleStack.Children.Add(proTag);
            Grid.SetColumn(titleStack, 0);

            // Segmented control
            Border tabsBorder = new Border
            {
                Background = BrushFromHex("#161A25"),
                BorderBrush = BrushFromHex("#222838"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(2.5),
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 0, 8, 0)
            };
            StackPanel tabsRow = new StackPanel { Orientation = Orientation.Horizontal };
            _tabInboxBtn = MakeTabButton("收件箱", true);
            _tabInboxBtn.Click += delegate { SwitchTab("inbox"); };
            _tabDigestBtn = MakeTabButton("战报", false);
            _tabDigestBtn.Click += delegate { SwitchTab("digest"); };
            tabsRow.Children.Add(_tabInboxBtn);
            tabsRow.Children.Add(_tabDigestBtn);
            tabsBorder.Child = tabsRow;
            Grid.SetColumn(tabsBorder, 1);

            // Ghost vector icon buttons (subtle hover background only)
            StackPanel iconRow = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            Button refreshBtn = MakeGhostIconButton(
                "M11,5.5 A4.5,4.5 0 1 0 10,8.8 M11,2.5 V5.5 H8",
                "立即巡检并刷新", "#94A3B8", "#1E2434");
            refreshBtn.Click += async delegate
            {
                await _client.RunSweepAsync();
                if (_activeTab == "digest") await _client.RefreshDigestAsync();
            };

            Button openWebBtn = MakeGhostIconButton(
                "M7,2 H11 V6 M11,2 L5.5,7.5 M9.5,7.5 V10.5 H2.5 V3.5 H5.5",
                "打开完整 Web 看板 (127.0.0.1:4310)", "#38BDF8", "#13293E");
            openWebBtn.Margin = new Thickness(2, 0, 0, 0);
            openWebBtn.Click += delegate
            {
                _client.OpenDashboardInBrowser();
                Collapse();
            };

            Button collapseBtn = MakeGhostIconButton(
                "M3,3 L9,9 M9,3 L3,9",
                "收起胶囊 (Esc)", "#7C879B", "#1E2434");
            collapseBtn.Margin = new Thickness(2, 0, 0, 0);
            collapseBtn.Click += delegate { Collapse(); };

            iconRow.Children.Add(refreshBtn);
            iconRow.Children.Add(openWebBtn);
            iconRow.Children.Add(collapseBtn);
            Grid.SetColumn(iconRow, 2);

            headerGrid.Children.Add(titleStack);
            headerGrid.Children.Add(tabsBorder);
            headerGrid.Children.Add(iconRow);
            headerBorder.Child = headerGrid;
            Grid.SetRow(headerBorder, 0);
            _expandedView.Children.Add(headerBorder);

            // 2. Inbox Panel
            _inboxPanel = new Grid();
            _inboxPanel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            _inboxPanel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            _inboxPanel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            _kpiGrid = new UniformGrid { Columns = 4, Margin = new Thickness(11, 12, 11, 10) };
            Grid.SetRow(_kpiGrid, 0);
            _inboxPanel.Children.Add(_kpiGrid);

            Grid stripRow = new Grid { Margin = new Thickness(14, 0, 14, 10) };
            stripRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            stripRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            _runtimeStrip = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            _bulkActionsPanel = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(_runtimeStrip, 0);
            Grid.SetColumn(_bulkActionsPanel, 1);
            stripRow.Children.Add(_runtimeStrip);
            stripRow.Children.Add(_bulkActionsPanel);
            Grid.SetRow(stripRow, 1);
            _inboxPanel.Children.Add(stripRow);

            ScrollViewer itemsScroll = new ScrollViewer
            {
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                Padding = new Thickness(14, 0, 10, 12)
            };
            _itemsStack = new StackPanel();
            itemsScroll.Content = _itemsStack;
            Grid.SetRow(itemsScroll, 2);
            _inboxPanel.Children.Add(itemsScroll);

            Grid.SetRow(_inboxPanel, 1);
            _expandedView.Children.Add(_inboxPanel);

            // 2b. Digest Panel
            _digestPanel = new Grid { Visibility = Visibility.Collapsed };
            ScrollViewer digestScroll = new ScrollViewer
            {
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                Padding = new Thickness(14, 12, 10, 12)
            };
            _digestStack = new StackPanel();
            digestScroll.Content = _digestStack;
            _digestPanel.Children.Add(digestScroll);
            Grid.SetRow(_digestPanel, 1);
            _expandedView.Children.Add(_digestPanel);

            // 3. Toast Banner
            _toastBanner = new Border
            {
                Background = BrushFromHex("#13263B"),
                BorderBrush = BrushFromHex("#1E456B"),
                BorderThickness = new Thickness(0, 1, 0, 0),
                Padding = new Thickness(14, 7, 14, 7),
                Visibility = Visibility.Collapsed
            };
            _toastText = new TextBlock
            {
                Foreground = BrushFromHex("#BAE6FD"),
                FontSize = 11.5,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            _toastBanner.Child = _toastText;
            Grid.SetRow(_toastBanner, 2);
            _expandedView.Children.Add(_toastBanner);

            // 4. Refined Footer Bar
            Border footerBorder = new Border
            {
                Background = BrushFromHex("#FF0F121B"),
                BorderBrush = BrushFromHex("#1D2230"),
                BorderThickness = new Thickness(0, 1, 0, 0),
                Padding = new Thickness(14, 0, 10, 0)
            };
            Grid footerGrid = new Grid();
            footerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            footerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _footerLeftText = new TextBlock
            {
                Text = "Windows 本机 · :4310",
                FontSize = 10.5,
                Foreground = BrushFromHex("#6B768C"),
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            Grid.SetColumn(_footerLeftText, 0);

            StackPanel footerRight = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };

            _dockButtonsPanel = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 8, 0),
                ToolTip = "一键切换贴靠屏幕边缘（也可直接拖动收起态胶囊）"
            };
            _dockButtonsPanel.Children.Add(MakeDockMiniButton("↑", "top", "贴靠顶部"));
            _dockButtonsPanel.Children.Add(MakeDockMiniButton("→", "right", "贴靠右侧（不挡标签栏）"));
            _dockButtonsPanel.Children.Add(MakeDockMiniButton("↓", "bottom", "贴靠底部"));
            _dockButtonsPanel.Children.Add(MakeDockMiniButton("←", "left", "贴靠左侧"));

            Border divider = new Border
            {
                Width = 1,
                Height = 12,
                Background = BrushFromHex("#242A3A"),
                Margin = new Thickness(0, 0, 8, 0),
                VerticalAlignment = VerticalAlignment.Center
            };

            Button hideBtn = MakeInlineLink("隐藏", "#7C879B", "#1C2230");
            hideBtn.Click += delegate { ToggleManualVisibility(); };

            footerRight.Children.Add(_dockButtonsPanel);
            footerRight.Children.Add(divider);
            footerRight.Children.Add(hideBtn);
            Grid.SetColumn(footerRight, 1);

            footerGrid.Children.Add(_footerLeftText);
            footerGrid.Children.Add(footerRight);
            footerBorder.Child = footerGrid;
            Grid.SetRow(footerBorder, 3);
            _expandedView.Children.Add(footerBorder);
        }

        private Button MakeDockMiniButton(string glyph, string targetEdge, string tooltip)
        {
            Button btn = new Button
            {
                Content = glyph,
                Tag = targetEdge,
                ToolTip = tooltip,
                Width = 20,
                Height = 20,
                FontSize = 10.5,
                Margin = new Thickness(1, 0, 1, 0),
                Foreground = BrushFromHex("#6B768C"),
                Background = System.Windows.Media.Brushes.Transparent,
                BorderThickness = new Thickness(0),
                Cursor = Cursors.Hand,
                Template = CreateHoverButtonTemplate(5, "#1D2434")
            };
            btn.Click += delegate
            {
                DockToEdge(targetEdge, targetEdge == "left" || targetEdge == "right" ? 0.35 : 0.5);
                OnToastRequested("已切换至" + tooltip);
            };
            return btn;
        }

        private void RefreshDockButtonsHighlight()
        {
            if (_dockButtonsPanel == null) return;
            for (int i = 0; i < _dockButtonsPanel.Children.Count; i++)
            {
                Button b = _dockButtonsPanel.Children[i] as Button;
                if (b == null) continue;
                bool active = (b.Tag as string) == _settings.dockEdge;
                b.Background = active ? BrushFromHex("#1A2D45") : System.Windows.Media.Brushes.Transparent;
                b.Foreground = active ? BrushFromHex("#38BDF8") : BrushFromHex("#6B768C");
            }
        }

        private Button MakeTabButton(string label, bool active)
        {
            Button btn = new Button();
            btn.Content = label;
            btn.FontSize = 11.5;
            btn.Padding = new Thickness(10, 3, 10, 3);
            btn.Cursor = Cursors.Hand;
            btn.BorderThickness = new Thickness(0);
            ApplyTabStyle(btn, active);
            return btn;
        }

        private void ApplyTabStyle(Button btn, bool active)
        {
            btn.Background = active ? BrushFromHex("#242B3D") : System.Windows.Media.Brushes.Transparent;
            btn.Foreground = active ? BrushFromHex("#F8FAFC") : BrushFromHex("#7D889E");
            btn.FontWeight = active ? FontWeights.SemiBold : FontWeights.Normal;
            btn.Template = CreateHoverButtonTemplate(6, active ? "#2B3347" : "#1D2230");
        }

        private Button MakeGhostIconButton(string pathData, string tooltip, string fgHex, string hoverBgHex)
        {
            Button btn = new Button();
            btn.Content = MakeVectorIcon(pathData, fgHex, 12.0, false);
            btn.ToolTip = tooltip;
            btn.Width = 28;
            btn.Height = 26;
            btn.Background = System.Windows.Media.Brushes.Transparent;
            btn.BorderThickness = new Thickness(0);
            btn.Cursor = Cursors.Hand;
            btn.Template = CreateHoverButtonTemplate(7, hoverBgHex);
            return btn;
        }

        private Button MakeInlineLink(string text, string fgHex, string hoverBgHex)
        {
            Button btn = new Button();
            btn.Content = text;
            btn.FontSize = 11;
            btn.Foreground = BrushFromHex(fgHex);
            btn.Background = System.Windows.Media.Brushes.Transparent;
            btn.BorderThickness = new Thickness(0);
            btn.Padding = new Thickness(6, 2.5, 6, 2.5);
            btn.Cursor = Cursors.Hand;
            btn.Template = CreateHoverButtonTemplate(5, hoverBgHex);
            return btn;
        }

        private Button MakeSmallPillButton(string text, string fgHex, string bgHex, string hoverBgHex)
        {
            Button btn = new Button();
            btn.Content = text;
            btn.FontSize = 11;
            btn.FontWeight = FontWeights.Medium;
            btn.Foreground = BrushFromHex(fgHex);
            btn.Background = BrushFromHex(bgHex);
            btn.BorderThickness = new Thickness(0);
            btn.Padding = new Thickness(9, 3.5, 9, 3.5);
            btn.Margin = new Thickness(0, 0, 6, 0);
            btn.Cursor = Cursors.Hand;
            btn.Template = CreateHoverButtonTemplate(6, hoverBgHex);
            return btn;
        }

        private static ControlTemplate CreateHoverButtonTemplate(double radius, string hoverBgHex)
        {
            ControlTemplate tpl = new ControlTemplate(typeof(Button));
            FrameworkElementFactory border = new FrameworkElementFactory(typeof(Border));
            border.Name = "bd";
            border.SetValue(Border.CornerRadiusProperty, new CornerRadius(radius));
            border.SetBinding(Border.BackgroundProperty, new System.Windows.Data.Binding("Background") { RelativeSource = System.Windows.Data.RelativeSource.TemplatedParent });
            border.SetBinding(Border.BorderBrushProperty, new System.Windows.Data.Binding("BorderBrush") { RelativeSource = System.Windows.Data.RelativeSource.TemplatedParent });
            border.SetBinding(Border.BorderThicknessProperty, new System.Windows.Data.Binding("BorderThickness") { RelativeSource = System.Windows.Data.RelativeSource.TemplatedParent });
            border.SetBinding(Border.PaddingProperty, new System.Windows.Data.Binding("Padding") { RelativeSource = System.Windows.Data.RelativeSource.TemplatedParent });

            FrameworkElementFactory cp = new FrameworkElementFactory(typeof(ContentPresenter));
            cp.SetValue(ContentPresenter.HorizontalAlignmentProperty, HorizontalAlignment.Center);
            cp.SetValue(ContentPresenter.VerticalAlignmentProperty, VerticalAlignment.Center);
            border.AppendChild(cp);

            tpl.VisualTree = border;

            Trigger hover = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
            hover.Setters.Add(new Setter(Border.BackgroundProperty, BrushFromHex(hoverBgHex), "bd"));
            tpl.Triggers.Add(hover);

            Trigger pressed = new Trigger { Property = ButtonBase.IsPressedProperty, Value = true };
            pressed.Setters.Add(new Setter(UIElement.OpacityProperty, 0.72));
            tpl.Triggers.Add(pressed);

            return tpl;
        }

        private void SwitchTab(string tab)
        {
            _activeTab = tab;
            ApplyTabStyle(_tabInboxBtn, tab == "inbox");
            ApplyTabStyle(_tabDigestBtn, tab == "digest");
            _inboxPanel.Visibility = tab == "inbox" ? Visibility.Visible : Visibility.Collapsed;
            _digestPanel.Visibility = tab == "digest" ? Visibility.Visible : Visibility.Collapsed;
            if (tab == "digest")
            {
                RenderDigest(_client.LatestDigest);
                Task.Run(delegate { return _client.RefreshDigestAsync(); });
            }
        }

        // ---- Free 2D Drag + 4-Edge Magnetic Snap ----

        private void OnNotchMouseDown(object sender, MouseButtonEventArgs e)
        {
            if (_isExpanded) return;
            _pointerDown = true;
            _isDragging = false;
            _dragStartScreen = PointToScreen(e.GetPosition(this));
            _dragStartWinLeft = Left;
            _dragStartWinTop = Top;
            _collapsedView.CaptureMouse();
        }

        private void OnNotchMouseMove(object sender, MouseEventArgs e)
        {
            if (!_pointerDown || _isExpanded) return;
            System.Windows.Point cur = PointToScreen(e.GetPosition(this));
            double dx = cur.X - _dragStartScreen.X;
            double dy = cur.Y - _dragStartScreen.Y;
            if (!_isDragging && (Math.Abs(dx) >= 6.0 || Math.Abs(dy) >= 6.0))
            {
                _isDragging = true;
                Opacity = 0.96;
                _shellBorder.CornerRadius = new CornerRadius(12);
                _shellBorder.BorderThickness = new Thickness(1);
                _shellBorder.BorderBrush = BrushFromHex("#38BDF8");
            }
            if (_isDragging)
            {
                Rect work = SystemParameters.WorkArea;
                double nextLeft = _dragStartWinLeft + dx;
                double nextTop = _dragStartWinTop + dy;
                if (nextLeft < work.Left) nextLeft = work.Left;
                if (nextTop < 0) nextTop = 0;
                if (nextLeft + Width > work.Right) nextLeft = work.Right - Width;
                if (nextTop + Height > work.Bottom) nextTop = work.Bottom - Height;
                Left = Math.Round(nextLeft);
                Top = Math.Round(nextTop);
            }
        }

        private void OnNotchMouseUp(object sender, MouseButtonEventArgs e)
        {
            if (!_pointerDown) return;
            _pointerDown = false;
            if (_collapsedView.IsMouseCaptured) _collapsedView.ReleaseMouseCapture();

            if (_isDragging)
            {
                _isDragging = false;
                SnapToNearestEdge();
                AnimateOpacity(IdleOpacity, 180);
            }
            else
            {
                Expand();
            }
        }

        private void SnapToNearestEdge()
        {
            Rect work = SystemParameters.WorkArea;
            double screenW = SystemParameters.PrimaryScreenWidth;
            double cx = Left + Width / 2.0;
            double cy = Top + Height / 2.0;

            double distTop = Math.Abs(cy - 0.0);
            double distBottom = Math.Abs(work.Bottom - cy);
            double distLeft = Math.Abs(cx - work.Left);
            double distRight = Math.Abs(screenW - cx);

            string best = "top";
            double minD = distTop;
            if (distRight < minD) { minD = distRight; best = "right"; }
            if (distLeft < minD) { minD = distLeft; best = "left"; }
            if (distBottom < minD) { best = "bottom"; }

            double ratio = (best == "top" || best == "bottom")
                ? (cx / Math.Max(1.0, screenW))
                : ((cy - work.Top) / Math.Max(1.0, work.Height));

            DockToEdge(best, ratio);
        }

        private void DockToEdge(string edge, double ratio)
        {
            if (ratio < 0.08) ratio = 0.08;
            if (ratio > 0.92) ratio = 0.92;
            _settings.dockEdge = edge;
            _settings.edgeRatio = ratio;
            _client.SaveSettings(_settings);

            ApplyDockVisualChrome(_isExpanded);
            RenderCollapsed(_client.LatestSnapshot, _client.ServerOnline);
            PositionWindow(_isExpanded);
        }

        private void OnNotchRightClick(object sender, MouseButtonEventArgs e)
        {
            if (_trayIcon != null && _trayIcon.ContextMenuStrip != null)
            {
                _contextMenuOpen = true;
                System.Drawing.Point pos = WinForms.Cursor.Position;
                _trayIcon.ContextMenuStrip.Show(pos);
            }
        }

        private void OnWindowKeyDown(object sender, KeyEventArgs e)
        {
            if (e.Key == Key.Escape && _isExpanded)
            {
                Collapse();
            }
        }

        private void OnWindowDeactivated(object sender, EventArgs e)
        {
            if (!_isExpanded || _contextMenuOpen) return;
            if ((DateTime.UtcNow - _expandedAtUtc).TotalMilliseconds < 280) return;
            Collapse();
        }

        public void Expand()
        {
            if (_isExpanded) return;
            _manuallyHidden = false;
            _fullscreenHidden = false;
            if (Visibility != Visibility.Visible) Show();

            _isExpanded = true;
            _expandedAtUtc = DateTime.UtcNow;

            BeginAnimation(UIElement.OpacityProperty, null);
            Opacity = 1.0;

            _collapsedView.Visibility = Visibility.Collapsed;
            _expandedView.Visibility = Visibility.Visible;
            ApplyDockVisualChrome(true);

            Width = ExpandedWidth;
            Height = ExpandedHeight;
            PositionWindow(true);

            _expandedView.Opacity = 0;
            DoubleAnimation fade = new DoubleAnimation(0.0, 1.0, new Duration(TimeSpan.FromMilliseconds(130)));
            _expandedView.BeginAnimation(UIElement.OpacityProperty, fade);

            RenderExpanded(_client.LatestSnapshot, _client.ServerOnline);
            Activate();
            Focus();

            Task.Run(delegate { return _client.RefreshInboxAsync(true); });
            if (_activeTab == "digest")
            {
                Task.Run(delegate { return _client.RefreshDigestAsync(); });
            }
        }

        public void Collapse()
        {
            if (!_isExpanded) return;
            _isExpanded = false;
            _expandedView.Visibility = Visibility.Collapsed;
            _collapsedView.Visibility = Visibility.Visible;
            ApplyDockVisualChrome(false);
            PositionWindow(false);
            AnimateOpacity(IdleOpacity, 160);
        }

        private void PositionWindow(bool expanded)
        {
            Rect work = SystemParameters.WorkArea;
            double screenW = SystemParameters.PrimaryScreenWidth;
            string edge = _settings.dockEdge;

            if (!expanded)
            {
                Width = _currentPillW;
                Height = _currentPillH;
            }

            double winW = Width;
            double winH = Height;

            if (edge == "top")
            {
                double cx = screenW * _settings.edgeRatio;
                double left = cx - winW / 2.0;
                if (left < 4) left = 4;
                if (left + winW > screenW - 4) left = screenW - winW - 4;
                Left = Math.Round(left);
                Top = 0;
            }
            else if (edge == "bottom")
            {
                double cx = screenW * _settings.edgeRatio;
                double left = cx - winW / 2.0;
                if (left < 4) left = 4;
                if (left + winW > screenW - 4) left = screenW - winW - 4;
                Left = Math.Round(left);
                Top = Math.Round(work.Bottom - winH);
            }
            else if (edge == "right")
            {
                double cy = work.Top + work.Height * _settings.edgeRatio;
                double top = cy - winH / 2.0;
                if (top < work.Top + 4) top = work.Top + 4;
                if (top + winH > work.Bottom - 4) top = work.Bottom - winH - 4;
                Left = Math.Round(screenW - winW);
                Top = Math.Round(top);
            }
            else // left
            {
                double cy = work.Top + work.Height * _settings.edgeRatio;
                double top = cy - winH / 2.0;
                if (top < work.Top + 4) top = work.Top + 4;
                if (top + winH > work.Bottom - 4) top = work.Bottom - winH - 4;
                Left = Math.Round(work.Left);
                Top = Math.Round(top);
            }
        }

        // ---- Rendering ----

        private void OnSnapshotUpdated(ActionInboxSnapshot snap, bool online)
        {
            Dispatcher.BeginInvoke(new Action(delegate
            {
                RenderCollapsed(snap, online);
                if (_isExpanded)
                {
                    RenderExpanded(snap, online);
                }
            }));
        }

        private void OnDigestUpdated(DailyDigestReport report)
        {
            Dispatcher.BeginInvoke(new Action(delegate
            {
                if (_isExpanded && _activeTab == "digest")
                {
                    RenderDigest(report);
                }
            }));
        }

        private void OnToastRequested(string msg)
        {
            Dispatcher.BeginInvoke(new Action(delegate
            {
                _toastText.Text = msg;
                _toastBanner.Visibility = Visibility.Visible;
                _toastTimer.Stop();
                _toastTimer.Start();
            }));
        }

        private void RenderCollapsed(ActionInboxSnapshot snap, bool online)
        {
            string dotHex;
            string ringHex;
            string accentMid;
            System.Drawing.Color trayColor;
            string mainText;
            string mainFg;
            string subText = "";
            string glyphData = null;
            bool glyphFilled = true;
            bool isActiveState = false;
            string tooltip;

            if (!online || snap == null)
            {
                dotHex = "#F97316";
                ringHex = "#38F97316";
                accentMid = "#BBF97316";
                trayColor = System.Drawing.Color.FromArgb(249, 115, 22);
                mainText = IsVerticalEdge ? "!" : "离线";
                mainFg = "#FDBA74";
                tooltip = "AgentHub_Pro 离线（点击展开 · 拖到任意屏幕边 · 右键菜单）";
            }
            else
            {
                int alerts = 0;
                int waiting = 0;
                int delivered = 0;
                for (int i = 0; i < snap.items.Count; i++)
                {
                    InboxActionItem it = snap.items[i];
                    if (it.acked) continue;
                    if (it.bucket == "p0_alert") alerts++;
                    else if (it.bucket == "p1_waiting") waiting++;
                    else if (it.bucket == "p2_delivered") delivered++;
                }
                int running = snap.kpis != null ? snap.kpis.runningNow : 0;

                if (snap.killSwitch)
                {
                    dotHex = "#EF4444";
                    ringHex = "#44EF4444";
                    accentMid = "#CCEF4444";
                    trayColor = System.Drawing.Color.FromArgb(239, 68, 68);
                    mainText = IsVerticalEdge ? "停" : "急停";
                    mainFg = "#FCA5A5";
                }
                else if (alerts > 0)
                {
                    dotHex = "#FB7185";
                    ringHex = "#44FB7185";
                    accentMid = "#CCFB7185";
                    trayColor = System.Drawing.Color.FromArgb(244, 63, 94);
                    glyphData = "M6,1 L11.5,10.5 H0.5 Z";
                    mainText = alerts.ToString();
                    mainFg = "#FDA4AF";
                    isActiveState = true;
                    if (running > 0) subText = "·" + running;
                }
                else if (waiting > 0)
                {
                    dotHex = "#FBBF24";
                    ringHex = "#44FBBF24";
                    accentMid = "#CCFBBF24";
                    trayColor = System.Drawing.Color.FromArgb(245, 158, 11);
                    glyphData = "M6,1.5 V6.8 M6,9.5 V10.2";
                    glyphFilled = false;
                    mainText = IsVerticalEdge ? waiting.ToString() : ("待确认 " + waiting);
                    mainFg = "#FDE68A";
                    isActiveState = true;
                }
                else if (running > 0)
                {
                    dotHex = "#38BDF8";
                    ringHex = "#4438BDF8";
                    accentMid = "#CC38BDF8";
                    trayColor = System.Drawing.Color.FromArgb(56, 189, 248);
                    glyphData = "M7,0.5 L1.5,7 H5.8 L4.8,12.5 L10.5,5.5 H6.2 Z";
                    mainText = IsVerticalEdge ? running.ToString() : ("运行 " + running);
                    mainFg = "#7DD3FC";
                    isActiveState = true;
                    if (delivered > 0 && !IsVerticalEdge) subText = "✓" + delivered;
                }
                else if (delivered > 0)
                {
                    dotHex = "#34D399";
                    ringHex = "#3A34D399";
                    accentMid = "#AA34D399";
                    trayColor = System.Drawing.Color.FromArgb(52, 211, 153);
                    glyphData = "M1.5,6.5 L4.8,9.8 L10.8,2.8";
                    glyphFilled = false;
                    mainText = IsVerticalEdge ? delivered.ToString() : ("待验收 " + delivered);
                    mainFg = "#A7F3D0";
                    isActiveState = true;
                }
                else
                {
                    dotHex = "#34D399";
                    ringHex = "#2E34D399";
                    accentMid = "#6634D399";
                    trayColor = System.Drawing.Color.FromArgb(52, 211, 153);
                    mainText = IsVerticalEdge ? "OK" : "就绪";
                    mainFg = "#94A3B8";
                }

                tooltip = string.Format("AgentHub_Pro | 在跑 {0} | 等拍板 {1} | 待验收 {2} | 异常 {3}", running, waiting, delivered, alerts);
            }

            _notchDot.Fill = BrushFromHex(dotHex);
            _notchDotRing.Fill = BrushFromHex(ringHex);
            _accentLine.Background = MakeAccentStripBrush("#00000000", accentMid, "#00000000", IsVerticalEdge);

            if (!string.IsNullOrEmpty(glyphData))
            {
                _notchGlyphHost.Content = MakeVectorIcon(glyphData, mainFg, 10.5, glyphFilled);
                _notchGlyphHost.Visibility = Visibility.Visible;
            }
            else
            {
                _notchGlyphHost.Content = null;
                _notchGlyphHost.Visibility = Visibility.Collapsed;
            }

            _notchCountText.Text = mainText;
            _notchCountText.Foreground = BrushFromHex(mainFg);
            _notchCountText.FontSize = IsVerticalEdge ? 10.0 : 11.0;

            if (!string.IsNullOrEmpty(subText))
            {
                _notchSubDot.Text = subText;
                _notchSubDot.Visibility = Visibility.Visible;
            }
            else
            {
                _notchSubDot.Visibility = Visibility.Collapsed;
            }

            if (IsVerticalEdge)
            {
                _currentPillW = VertPillWidth;
                _currentPillH = isActiveState ? VertPillHeightActive : VertPillHeightIdle;
            }
            else
            {
                _currentPillW = isActiveState ? HorizPillWidthActive : HorizPillWidthIdle;
                _currentPillH = HorizPillHeight;
            }

            if (!_isExpanded && !_isDragging)
            {
                PositionWindow(false);
            }

            _collapsedView.ToolTip = tooltip + "（单击展开 · 拖至任意屏幕边贴靠 · 右键菜单）";
            UpdateTrayIcon(trayColor, tooltip.Length > 62 ? tooltip.Substring(0, 62) : tooltip);
        }

        private void RenderExpanded(ActionInboxSnapshot snap, bool online)
        {
            _headerDot.Fill = BrushFromHex(online ? "#34D399" : "#F97316");

            _kpiGrid.Children.Clear();
            _runtimeStrip.Children.Clear();
            _bulkActionsPanel.Children.Clear();
            _itemsStack.Children.Clear();

            if (!online || snap == null)
            {
                Border offlineCard = new Border
                {
                    Background = BrushFromHex("#19141C"),
                    BorderBrush = BrushFromHex("#5C2D22"),
                    BorderThickness = new Thickness(1),
                    CornerRadius = new CornerRadius(12),
                    Padding = new Thickness(18),
                    Margin = new Thickness(0, 28, 0, 0)
                };
                StackPanel sp = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center };
                sp.Children.Add(new TextBlock
                {
                    Text = "本地 AgentHub 服务 (:4310) 暂未响应",
                    Foreground = BrushFromHex("#FDBA74"),
                    FontWeight = FontWeights.SemiBold,
                    FontSize = 13,
                    HorizontalAlignment = HorizontalAlignment.Center
                });
                sp.Children.Add(new TextBlock
                {
                    Text = _client.LastError ?? "请点击下方按钮一键重启本地后端服务",
                    Foreground = BrushFromHex("#8892A6"),
                    FontSize = 11.5,
                    Margin = new Thickness(0, 6, 0, 14),
                    HorizontalAlignment = HorizontalAlignment.Center
                });
                Button restartBtn = MakeSmallPillButton("重启本地 AgentHub 服务", "#FFFFFF", "#2563EB", "#1D4ED8");
                restartBtn.HorizontalAlignment = HorizontalAlignment.Center;
                restartBtn.Click += delegate { _client.RestartBackendServer(); };
                sp.Children.Add(restartBtn);
                offlineCard.Child = sp;
                _itemsStack.Children.Add(offlineCard);
                _footerLeftText.Text = "服务离线 · 127.0.0.1:4310";
                return;
            }

            int alertCount = snap.kpis.alertsTotal.HasValue
                ? snap.kpis.alertsTotal.Value
                : snap.items.Count(delegate(InboxActionItem x) { return !x.acked && x.bucket == "p0_alert"; });

            // Semantic KPI cards — each keeps its true semantic color when selected (never dull gray, never protruding bar!)
            _kpiGrid.Children.Add(BuildKpiCard("等拍板", snap.kpis.waitingForYou, "#FBBF24", "#22F59E0B", "#78F59E0B", "p1_waiting"));
            _kpiGrid.Children.Add(BuildKpiCard("在跑", snap.kpis.runningNow, "#38BDF8", "#2038BDF8", "#7838BDF8", "p3_running"));
            _kpiGrid.Children.Add(BuildKpiCard("今日交付", snap.kpis.deliveredToday, "#34D399", "#2034D399", "#7834D399", "p2_delivered"));
            _kpiGrid.Children.Add(BuildKpiCard("异常", alertCount, alertCount > 0 ? "#FB7185" : "#34D399", "#20FB7185", "#78FB7185", "p0_alert"));

            // Whisper-clean runtime pills
            for (int i = 0; i < snap.runtimes.Count; i++)
            {
                InboxRuntimePill rt = snap.runtimes[i];
                if (rt.health == "unknown" && rt.summary != null && rt.summary.Contains("未安装"))
                {
                    continue;
                }
                Border pill = new Border
                {
                    Background = BrushFromHex("#151924"),
                    BorderBrush = BrushFromHex("#23293A"),
                    BorderThickness = new Thickness(1),
                    CornerRadius = new CornerRadius(10),
                    Padding = new Thickness(8, 3, 8, 3),
                    Margin = new Thickness(0, 0, 5, 0),
                    ToolTip = string.Format("{0}: {1}", rt.name, rt.summary)
                };
                StackPanel row = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
                string dotColor = "#64748B";
                if (rt.health == "busy") dotColor = "#38BDF8";
                else if (rt.health == "healthy") dotColor = "#34D399";
                else if (rt.health == "degraded") dotColor = "#FBBF24";
                else if (rt.health == "down") dotColor = "#FB7185";

                row.Children.Add(new Ellipse { Width = 5.5, Height = 5.5, Fill = BrushFromHex(dotColor), Margin = new Thickness(0, 0, 5, 0) });
                row.Children.Add(new TextBlock { Text = rt.ShortName, FontSize = 10.5, Foreground = BrushFromHex("#CBD5E1"), FontWeight = FontWeights.Medium });
                if (rt.runningSessions > 0)
                {
                    row.Children.Add(new TextBlock
                    {
                        Text = " " + rt.runningSessions,
                        FontFamily = MonoFont,
                        FontSize = 10,
                        FontWeight = FontWeights.Bold,
                        Foreground = BrushFromHex("#38BDF8")
                    });
                }
                pill.Child = row;
                _runtimeStrip.Children.Add(pill);
            }

            // Cohesive right-side controls
            if (!string.IsNullOrEmpty(_selectedBucket))
            {
                Button allBtn = MakeSmallPillButton("全部", "#7DD3FC", "#12263A", "#193550");
                allBtn.Padding = new Thickness(8, 2.5, 8, 2.5);
                allBtn.Click += delegate
                {
                    _selectedBucket = null;
                    RenderExpanded(_client.LatestSnapshot, _client.ServerOnline);
                };
                _bulkActionsPanel.Children.Add(allBtn);
            }

            int unackedDelivered = snap.items.Count(delegate(InboxActionItem x) { return !x.acked && x.bucket == "p2_delivered"; });
            if (unackedDelivered > 1)
            {
                Button ackAllBtn = MakeSmallPillButton("全验收", "#A7F3D0", "#122E23", "#183F30");
                ackAllBtn.Padding = new Thickness(8, 2.5, 8, 2.5);
                ackAllBtn.Click += async delegate { await _client.AckAllDeliveredAsync(); };
                _bulkActionsPanel.Children.Add(ackAllBtn);
            }

            Button ackToggle = MakeInlineLink(_client.IncludeAcked ? "隐藏已验收" : "已验收", _client.IncludeAcked ? "#CBD5E1" : "#6E798F", "#1B202E");
            ackToggle.Click += async delegate
            {
                _client.IncludeAcked = !_client.IncludeAcked;
                await _client.RefreshInboxAsync(false);
            };
            _bulkActionsPanel.Children.Add(ackToggle);

            List<InboxActionItem> visible = new List<InboxActionItem>();
            for (int i = 0; i < snap.items.Count; i++)
            {
                InboxActionItem item = snap.items[i];
                if (!string.IsNullOrEmpty(_selectedBucket) && item.bucket != _selectedBucket) continue;
                visible.Add(item);
            }

            if (visible.Count == 0)
            {
                // Airy, borderless Zen empty state with subtle radial icon badge
                StackPanel sp = new StackPanel
                {
                    HorizontalAlignment = HorizontalAlignment.Center,
                    Margin = new Thickness(0, 62, 0, 20)
                };

                Border iconCircle = new Border
                {
                    Width = 44,
                    Height = 44,
                    CornerRadius = new CornerRadius(22),
                    Background = BrushFromHex("#162924"),
                    BorderBrush = BrushFromHex("#22493D"),
                    BorderThickness = new Thickness(1),
                    HorizontalAlignment = HorizontalAlignment.Center
                };
                iconCircle.Child = MakeVectorIcon("M1.5,6.5 L4.8,9.8 L10.8,2.8", "#34D399", 18, false);
                sp.Children.Add(iconCircle);

                sp.Children.Add(new TextBlock
                {
                    Text = "当前一切平静",
                    FontSize = 14,
                    FontWeight = FontWeights.SemiBold,
                    Foreground = BrushFromHex("#E2E8F0"),
                    Margin = new Thickness(0, 14, 0, 0),
                    HorizontalAlignment = HorizontalAlignment.Center
                });
                sp.Children.Add(new TextBlock
                {
                    Text = string.IsNullOrEmpty(_selectedBucket)
                        ? "暂无需要拍板或待处理的 Agent 事项"
                        : "当前分组暂无事项",
                    FontSize = 11.5,
                    Foreground = BrushFromHex("#6B768C"),
                    Margin = new Thickness(0, 5, 0, 0),
                    HorizontalAlignment = HorizontalAlignment.Center
                });

                if (!string.IsNullOrEmpty(_selectedBucket))
                {
                    Button resetBtn = MakeSmallPillButton(
                        snap.items.Count > 0
                            ? string.Format("查看全部事项 ({0})", snap.items.Count)
                            : "返回全部视图",
                        "#CBD5E1",
                        "#1A1F2E",
                        "#242B3E"
                    );
                    resetBtn.Margin = new Thickness(0, 14, 0, 0);
                    resetBtn.HorizontalAlignment = HorizontalAlignment.Center;
                    resetBtn.Click += delegate
                    {
                        _selectedBucket = null;
                        RenderExpanded(_client.LatestSnapshot, _client.ServerOnline);
                    };
                    sp.Children.Add(resetBtn);
                }

                _itemsStack.Children.Add(sp);
            }
            else
            {
                for (int i = 0; i < visible.Count; i++)
                {
                    _itemsStack.Children.Add(BuildItemCard(visible[i]));
                }
            }

            string footerInfo = string.Format(
                "今日 {0} tok · 命中 {1:0}%{2}",
                FormatHelpers.CompactTokens(snap.kpis.todayTokens),
                snap.kpis.cacheHitRate30d,
                snap.killSwitch ? " · [急停]" : ""
            );
            _footerLeftText.Text = footerInfo;
        }

        private Border BuildKpiCard(
            string label,
            int value,
            string semanticHex,
            string selectedBgHex,
            string selectedBorderHex,
            string bucketKey)
        {
            bool selected = _selectedBucket == bucketKey;
            bool hasCount = value > 0;

            string numColor = (selected || hasCount) ? semanticHex : "#647087";
            string labelColor = selected ? "#E2E8F0" : "#7B869C";
            System.Windows.Media.Brush bgBrush = selected
                ? (System.Windows.Media.Brush)BrushFromHex(selectedBgHex)
                : MakeVerticalGradient("#FF151924", "#FF12151F");
            string borderHex = selected ? selectedBorderHex : "#212636";

            Border card = new Border
            {
                Background = bgBrush,
                BorderBrush = BrushFromHex(borderHex),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(11),
                Padding = new Thickness(6, 9, 6, 7),
                Margin = new Thickness(3, 0, 3, 0),
                Cursor = Cursors.Hand
            };

            StackPanel sp = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center };

            sp.Children.Add(new TextBlock
            {
                Text = value.ToString(),
                FontFamily = MonoFont,
                FontSize = 18,
                FontWeight = FontWeights.SemiBold,
                Foreground = BrushFromHex(numColor),
                HorizontalAlignment = HorizontalAlignment.Center
            });

            sp.Children.Add(new TextBlock
            {
                Text = label,
                FontSize = 10.5,
                FontWeight = selected ? FontWeights.Medium : FontWeights.Normal,
                Foreground = BrushFromHex(labelColor),
                Margin = new Thickness(0, 2, 0, 5),
                HorizontalAlignment = HorizontalAlignment.Center
            });

            // Soft inset rounded pill indicator — NEVER touches corners!
            Border indicator = new Border
            {
                Width = selected ? 20 : 10,
                Height = 2.5,
                CornerRadius = new CornerRadius(1.25),
                HorizontalAlignment = HorizontalAlignment.Center,
                Background = selected
                    ? BrushFromHex(semanticHex)
                    : (hasCount ? BrushFromHex(selectedBorderHex) : System.Windows.Media.Brushes.Transparent)
            };
            sp.Children.Add(indicator);

            card.Child = sp;

            card.MouseEnter += delegate
            {
                if (!selected)
                {
                    card.Background = MakeVerticalGradient("#FF1B202E", "#FF161A26");
                    card.BorderBrush = BrushFromHex("#30384E");
                }
            };
            card.MouseLeave += delegate
            {
                if (!selected)
                {
                    card.Background = MakeVerticalGradient("#FF151924", "#FF12151F");
                    card.BorderBrush = BrushFromHex("#212636");
                }
            };
            card.MouseLeftButtonUp += delegate
            {
                _selectedBucket = (_selectedBucket == bucketKey) ? null : bucketKey;
                RenderExpanded(_client.LatestSnapshot, _client.ServerOnline);
            };
            return card;
        }

        private Border BuildItemCard(InboxActionItem item)
        {
            string accentHex = "#38BDF8";
            string badgeFg = "#7DD3FC";
            string badgeBg = "#11283B";
            if (item.bucket == "p0_alert") { accentHex = "#FB7185"; badgeFg = "#FDA4AF"; badgeBg = "#34151E"; }
            else if (item.bucket == "p1_waiting") { accentHex = "#FBBF24"; badgeFg = "#FDE68A"; badgeBg = "#332510"; }
            else if (item.bucket == "p2_delivered") { accentHex = "#34D399"; badgeFg = "#A7F3D0"; badgeBg = "#112D23"; }

            Border card = new Border
            {
                Background = BrushFromHex(item.acked ? "#FF10131C" : "#FF141823"),
                BorderBrush = BrushFromHex(item.acked ? "#1B202E" : "#22283A"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(11),
                Margin = new Thickness(0, 0, 0, 8),
                Opacity = item.acked ? 0.62 : 1.0
            };

            card.MouseEnter += delegate
            {
                if (!item.acked)
                {
                    card.Background = BrushFromHex("#FF181D2B");
                    card.BorderBrush = BrushFromHex("#2D354D");
                }
            };
            card.MouseLeave += delegate
            {
                if (!item.acked)
                {
                    card.Background = BrushFromHex("#FF141823");
                    card.BorderBrush = BrushFromHex("#22283A");
                }
            };

            Grid shell = new Grid();
            shell.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            shell.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            // Floating inset rounded accent pill (never clashes with card CornerRadius!)
            Border leftAccent = new Border
            {
                Width = 3,
                CornerRadius = new CornerRadius(1.5),
                Margin = new Thickness(8, 10, 0, 10),
                Background = BrushFromHex(item.acked ? "#323A4E" : accentHex)
            };
            Grid.SetColumn(leftAccent, 0);
            shell.Children.Add(leftAccent);

            StackPanel root = new StackPanel { Margin = new Thickness(10, 9, 11, 9) };

            Grid topRow = new Grid();
            topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            StackPanel tags = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            tags.Children.Add(MakeBadge(item.BucketLabel, badgeFg, badgeBg));
            tags.Children.Add(MakeBadge(item.RuntimeLabel, "#CBD5E1", "#1E2333"));
            if (item.IsRemote && !string.IsNullOrEmpty(item.hostLabel))
            {
                tags.Children.Add(MakeBadge(item.hostLabel, "#C4B5FD", "#281E44"));
            }
            Grid.SetColumn(tags, 0);

            TextBlock timeTxt = new TextBlock
            {
                Text = FormatHelpers.RelativeTime(item.timestamp),
                FontSize = 10,
                Foreground = BrushFromHex("#6B768C"),
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(timeTxt, 1);

            topRow.Children.Add(tags);
            topRow.Children.Add(timeTxt);
            root.Children.Add(topRow);

            root.Children.Add(new TextBlock
            {
                Text = string.IsNullOrEmpty(item.title) ? "(无标题会话)" : item.title,
                FontSize = 12.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = BrushFromHex("#F1F5F9"),
                TextWrapping = TextWrapping.Wrap,
                MaxHeight = 38,
                TextTrimming = TextTrimming.CharacterEllipsis,
                Margin = new Thickness(0, 6, 0, 3)
            });

            if (!string.IsNullOrEmpty(item.summary))
            {
                root.Children.Add(new TextBlock
                {
                    Text = item.summary,
                    FontSize = 11.2,
                    Foreground = BrushFromHex("#8D98AE"),
                    TextWrapping = TextWrapping.Wrap,
                    MaxHeight = 35,
                    TextTrimming = TextTrimming.CharacterEllipsis,
                    Margin = new Thickness(0, 0, 0, 5)
                });
            }

            List<string> metaParts = new List<string>();
            if (!string.IsNullOrEmpty(item.repoName))
            {
                metaParts.Add(string.IsNullOrEmpty(item.gitBranch) ? item.repoName : item.repoName + " (" + item.gitBranch + ")");
            }
            if (item.tokensUsed > 0)
            {
                metaParts.Add(FormatHelpers.CompactTokens(item.tokensUsed) + " tok");
            }
            if (metaParts.Count > 0)
            {
                root.Children.Add(new TextBlock
                {
                    Text = string.Join(" · ", metaParts.ToArray()),
                    FontFamily = MonoFont,
                    FontSize = 10,
                    Foreground = BrushFromHex("#626D82"),
                    Margin = new Thickness(0, 0, 0, 6)
                });
            }

            WrapPanel actions = new WrapPanel { Margin = new Thickness(0, 2, 0, 0) };
            string itemId = item.id;

            if (!item.acked && (item.bucket == "p2_delivered" || item.bucket == "p1_waiting" || item.bucket == "p0_alert"))
            {
                Button ackBtn = MakeSmallPillButton("验收", "#A7F3D0", "#133025", "#194233");
                ackBtn.Click += async delegate { await _client.AckItemAsync(itemId, "ack"); };
                actions.Children.Add(ackBtn);

                Button dismissBtn = MakeSmallPillButton("忽略", "#94A3B8", "#1D2230", "#262D40");
                dismissBtn.Click += async delegate { await _client.AckItemAsync(itemId, "dismiss"); };
                actions.Children.Add(dismissBtn);
            }
            else if (item.acked)
            {
                Button unackBtn = MakeSmallPillButton("恢复", "#7DD3FC", "#12283C", "#183754");
                unackBtn.Click += async delegate { await _client.UnackItemAsync(itemId); };
                actions.Children.Add(unackBtn);
            }

            if (!item.IsRemote && !string.IsNullOrEmpty(item.workspacePath))
            {
                string ws = item.workspacePath;
                Button dirBtn = MakeSmallPillButton("目录", "#CBD5E1", "#1D2230", "#262D40");
                dirBtn.Click += async delegate { await _client.OpenLocalTargetAsync("dir", ws, null); };
                actions.Children.Add(dirBtn);

                Button termBtn = MakeSmallPillButton("终端", "#CBD5E1", "#1D2230", "#262D40");
                termBtn.Click += async delegate { await _client.OpenLocalTargetAsync("terminal", ws, null); };
                actions.Children.Add(termBtn);
            }

            if (!string.IsNullOrEmpty(item.resumeCommand))
            {
                string cmd = item.resumeCommand;
                Button copyBtn = MakeSmallPillButton("复制续聊", "#7DD3FC", "#11283B", "#183954");
                copyBtn.Click += delegate
                {
                    try
                    {
                        Clipboard.SetText(cmd);
                        OnToastRequested("已复制续聊命令");
                    }
                    catch
                    {
                        OnToastRequested("复制失败");
                    }
                };
                actions.Children.Add(copyBtn);
            }

            if (actions.Children.Count > 0)
            {
                root.Children.Add(actions);
            }

            Grid.SetColumn(root, 1);
            shell.Children.Add(root);
            card.Child = shell;
            return card;
        }

        private Border MakeBadge(string text, string fgHex, string bgHex)
        {
            Border b = new Border
            {
                Background = BrushFromHex(bgHex),
                CornerRadius = new CornerRadius(5),
                Padding = new Thickness(6, 1.5, 6, 1.5),
                Margin = new Thickness(0, 0, 5, 0)
            };
            b.Child = new TextBlock
            {
                Text = text,
                FontSize = 9.5,
                FontWeight = FontWeights.SemiBold,
                Foreground = BrushFromHex(fgHex)
            };
            return b;
        }

        private void RenderDigest(DailyDigestReport report)
        {
            _digestStack.Children.Clear();
            if (report == null)
            {
                _digestStack.Children.Add(new TextBlock
                {
                    Text = "正在加载今日战报...",
                    Foreground = BrushFromHex("#7C879B"),
                    FontSize = 12,
                    HorizontalAlignment = HorizontalAlignment.Center,
                    Margin = new Thickness(0, 42, 0, 0)
                });
                return;
            }

            Border head = new Border
            {
                Background = BrushFromHex("#FF141823"),
                BorderBrush = BrushFromHex("#22283A"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(11),
                Padding = new Thickness(12, 10, 12, 10),
                Margin = new Thickness(0, 0, 0, 10)
            };
            StackPanel hsp = new StackPanel();
            hsp.Children.Add(new TextBlock
            {
                Text = string.Format("今日战报 · {0}", report.date ?? ""),
                FontSize = 11,
                Foreground = BrushFromHex("#38BDF8"),
                FontWeight = FontWeights.SemiBold
            });
            hsp.Children.Add(new TextBlock
            {
                Text = string.IsNullOrEmpty(report.headline) ? "今日运行平稳" : report.headline,
                FontSize = 12.2,
                Foreground = BrushFromHex("#F1F5F9"),
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 4, 0, 0)
            });
            head.Child = hsp;
            _digestStack.Children.Add(head);

            if (report.metrics != null)
            {
                UniformGrid mg = new UniformGrid { Columns = 4, Margin = new Thickness(-2, 0, -2, 12) };
                mg.Children.Add(MakeStaticMetric("活跃会话", report.metrics.activeSessionsToday.ToString(), "#38BDF8"));
                mg.Children.Add(MakeStaticMetric("今日提交", report.metrics.commitsToday.ToString(), "#34D399"));
                mg.Children.Add(MakeStaticMetric("Token", FormatHelpers.CompactTokens(report.metrics.todayTokens), "#C084FC"));
                mg.Children.Add(MakeStaticMetric("缓存命中", string.Format("{0:0}%", report.metrics.cacheHitRate30d), "#FBBF24"));
                _digestStack.Children.Add(mg);
            }

            if (report.highlights != null && report.highlights.Count > 0)
            {
                _digestStack.Children.Add(new TextBlock
                {
                    Text = "今日交付与进展",
                    FontSize = 11,
                    FontWeight = FontWeights.SemiBold,
                    Foreground = BrushFromHex("#9AA5BA"),
                    Margin = new Thickness(2, 0, 0, 7)
                });
                for (int i = 0; i < Math.Min(report.highlights.Count, 8); i++)
                {
                    DigestHighlight hl = report.highlights[i];
                    Border c = new Border
                    {
                        Background = BrushFromHex("#FF141823"),
                        BorderBrush = BrushFromHex("#22283A"),
                        BorderThickness = new Thickness(1),
                        CornerRadius = new CornerRadius(10),
                        Padding = new Thickness(10, 8, 10, 8),
                        Margin = new Thickness(0, 0, 0, 7)
                    };
                    StackPanel sp = new StackPanel();
                    sp.Children.Add(new TextBlock
                    {
                        Text = string.Format("[{0}] {1}", (hl.runtime ?? "").ToUpperInvariant(), hl.title ?? ""),
                        FontSize = 12,
                        FontWeight = FontWeights.SemiBold,
                        Foreground = BrushFromHex("#E2E8F0"),
                        TextTrimming = TextTrimming.CharacterEllipsis
                    });
                    if (!string.IsNullOrEmpty(hl.conclusion))
                    {
                        sp.Children.Add(new TextBlock
                        {
                            Text = hl.conclusion,
                            FontSize = 11,
                            Foreground = BrushFromHex("#8D98AE"),
                            TextWrapping = TextWrapping.Wrap,
                            MaxHeight = 34,
                            Margin = new Thickness(0, 3, 0, 0)
                        });
                    }
                    c.Child = sp;
                    _digestStack.Children.Add(c);
                }
            }

            if (!string.IsNullOrEmpty(report.markdownBody))
            {
                string md = report.markdownBody;
                Button copyMd = MakeSmallPillButton("复制完整 Markdown 战报", "#7DD3FC", "#11283B", "#183954");
                copyMd.HorizontalAlignment = HorizontalAlignment.Left;
                copyMd.Margin = new Thickness(0, 6, 0, 4);
                copyMd.Click += delegate
                {
                    try
                    {
                        Clipboard.SetText(md);
                        OnToastRequested("已复制今日战报 Markdown");
                    }
                    catch { }
                };
                _digestStack.Children.Add(copyMd);
            }
        }

        private Border MakeStaticMetric(string label, string val, string colorHex)
        {
            Border b = new Border
            {
                Background = BrushFromHex("#FF141823"),
                BorderBrush = BrushFromHex("#212636"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(6, 7, 6, 7),
                Margin = new Thickness(2.5, 0, 2.5, 0)
            };
            StackPanel sp = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center };
            sp.Children.Add(new TextBlock { Text = val, FontFamily = MonoFont, FontSize = 14, FontWeight = FontWeights.SemiBold, Foreground = BrushFromHex(colorHex), HorizontalAlignment = HorizontalAlignment.Center });
            sp.Children.Add(new TextBlock { Text = label, FontSize = 10, Foreground = BrushFromHex("#7B869C"), Margin = new Thickness(0, 2, 0, 0), HorizontalAlignment = HorizontalAlignment.Center });
            b.Child = sp;
            return b;
        }

        // ---- System Tray & Context Menu ----

        private void SetupTrayIcon()
        {
            _trayIcon = new WinForms.NotifyIcon();
            _trayIcon.Visible = true;
            _trayIcon.Text = "AgentHub_Pro";

            WinForms.ContextMenuStrip menu = new WinForms.ContextMenuStrip();
            menu.Closed += delegate { _contextMenuOpen = false; };

            menu.Items.Add("展开 / 收起面板", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(delegate
                {
                    if (_isExpanded) Collapse();
                    else Expand();
                }));
            });

            _visibilityMenuItem = new WinForms.ToolStripMenuItem("隐藏悬浮胶囊", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(ToggleManualVisibility));
            });
            menu.Items.Add(_visibilityMenuItem);

            WinForms.ToolStripMenuItem dockMenu = new WinForms.ToolStripMenuItem("切换贴靠边缘");
            dockMenu.DropDownItems.Add("贴靠右侧（推荐 · 不遮挡标签栏）", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(delegate { DockToEdge("right", 0.35); }));
            });
            dockMenu.DropDownItems.Add("贴靠顶部居中", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(delegate { DockToEdge("top", 0.5); }));
            });
            dockMenu.DropDownItems.Add("贴靠左侧", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(delegate { DockToEdge("left", 0.35); }));
            });
            dockMenu.DropDownItems.Add("贴靠底部居中", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(delegate { DockToEdge("bottom", 0.5); }));
            });
            menu.Items.Add(dockMenu);

            menu.Items.Add(new WinForms.ToolStripSeparator());

            menu.Items.Add("立即巡检并刷新", null, delegate
            {
                Task.Run(delegate { return _client.RunSweepAsync(); });
            });
            menu.Items.Add("打开完整 Web 看板 (127.0.0.1:4310)", null, delegate
            {
                _client.OpenDashboardInBrowser();
            });
            menu.Items.Add("切换全局急停开关", null, delegate
            {
                Task.Run(delegate { return _client.ToggleKillSwitchAsync(); });
            });
            menu.Items.Add("重启本地 AgentHub 服务", null, delegate
            {
                _client.RestartBackendServer();
            });

            menu.Items.Add(new WinForms.ToolStripSeparator());

            _startupMenuItem = new WinForms.ToolStripMenuItem();
            _startupMenuItem.Click += delegate { ToggleNotchStartup(); };
            RefreshStartupMenuText();
            menu.Items.Add(_startupMenuItem);

            menu.Items.Add("退出 AgentHub 悬浮窗", null, delegate
            {
                Dispatcher.BeginInvoke(new Action(delegate
                {
                    Application.Current.Shutdown();
                }));
            });

            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.MouseClick += delegate(object s, WinForms.MouseEventArgs e)
            {
                if (e.Button == WinForms.MouseButtons.Left)
                {
                    Dispatcher.BeginInvoke(new Action(delegate
                    {
                        if (_isExpanded) Collapse();
                        else Expand();
                    }));
                }
            };

            UpdateTrayIcon(System.Drawing.Color.FromArgb(100, 116, 139), "AgentHub_Pro");
        }

        private void ToggleManualVisibility()
        {
            if (_manuallyHidden)
            {
                _manuallyHidden = false;
                _fullscreenHidden = false;
                Show();
                PositionWindow(_isExpanded);
            }
            else
            {
                Collapse();
                _manuallyHidden = true;
                Hide();
            }
            if (_visibilityMenuItem != null)
            {
                _visibilityMenuItem.Text = _manuallyHidden ? "显示悬浮胶囊" : "隐藏悬浮胶囊";
            }
        }

        private static string GetStartupVbsPath()
        {
            return System.IO.Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Startup),
                "AgentHubNotch.vbs"
            );
        }

        private void RefreshStartupMenuText()
        {
            if (_startupMenuItem == null) return;
            bool enabled = File.Exists(GetStartupVbsPath());
            _startupMenuItem.Text = enabled ? "✓ 开机自启（点击取消）" : "启用开机自启";
        }

        private void ToggleNotchStartup()
        {
            try
            {
                string vbsPath = GetStartupVbsPath();
                if (File.Exists(vbsPath))
                {
                    File.Delete(vbsPath);
                    OnToastRequested("已取消悬浮窗开机自启");
                }
                else
                {
                    string exePath = Process.GetCurrentProcess().MainModule.FileName;
                    string content = string.Format(
                        "Set shell = CreateObject(\"WScript.Shell\"){0}shell.Run \"\"\"{1}\"\"\", 0, False{0}",
                        Environment.NewLine,
                        exePath
                    );
                    File.WriteAllText(vbsPath, content, Encoding.ASCII);
                    OnToastRequested("已开启悬浮窗开机自启");
                }
                RefreshStartupMenuText();
            }
            catch { }
        }

        private void UpdateTrayIcon(System.Drawing.Color dotColor, string tooltip)
        {
            if (_trayIcon == null) return;
            try
            {
                if (_lastTrayTooltip != tooltip)
                {
                    _trayIcon.Text = tooltip;
                    _lastTrayTooltip = tooltip;
                }
                if (_lastTrayColor == dotColor && _currentTrayHIcon != IntPtr.Zero)
                {
                    return;
                }
                _lastTrayColor = dotColor;

                using (Bitmap bmp = new Bitmap(24, 24))
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    g.Clear(System.Drawing.Color.Transparent);
                    using (SolidBrush bg = new SolidBrush(System.Drawing.Color.FromArgb(245, 13, 15, 22)))
                    {
                        g.FillEllipse(bg, 1, 1, 21, 21);
                    }
                    using (System.Drawing.Pen ring = new System.Drawing.Pen(System.Drawing.Color.FromArgb(180, 56, 66, 92), 1.5f))
                    {
                        g.DrawEllipse(ring, 1.5f, 1.5f, 20, 20);
                    }
                    using (SolidBrush core = new SolidBrush(dotColor))
                    {
                        g.FillEllipse(core, 7, 7, 10, 10);
                    }

                    IntPtr newHIcon = bmp.GetHicon();
                    System.Drawing.Icon newIcon = System.Drawing.Icon.FromHandle(newHIcon);
                    _trayIcon.Icon = newIcon;
                    if (_currentTrayHIcon != IntPtr.Zero)
                    {
                        DestroyIcon(_currentTrayHIcon);
                    }
                    _currentTrayHIcon = newHIcon;
                }
            }
            catch { }
        }

        // ---- Fullscreen Auto-Hide ----

        private void CheckFullscreenTick(object sender, EventArgs e)
        {
            if (_manuallyHidden || _isExpanded || !_settings.autoHideFullscreen) return;
            try
            {
                IntPtr fg = GetForegroundWindow();
                if (fg == IntPtr.Zero) return;
                IntPtr selfHwnd = new WindowInteropHelper(this).Handle;
                if (fg == selfHwnd) return;

                StringBuilder cls = new StringBuilder(64);
                GetClassName(fg, cls, cls.Capacity);
                string clsName = cls.ToString();
                if (clsName == "Progman" || clsName == "WorkerW" || clsName == "Shell_TrayWnd" || clsName == "Shell_SecondaryTrayWnd")
                {
                    if (_fullscreenHidden)
                    {
                        _fullscreenHidden = false;
                        Show();
                    }
                    return;
                }

                RECT winRect;
                if (!GetWindowRect(fg, out winRect)) return;
                IntPtr mon = MonitorFromWindow(fg, 2);
                MONITORINFO mi = new MONITORINFO();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (!GetMonitorInfo(mon, ref mi)) return;

                bool coversMonitor =
                    winRect.Left <= mi.rcMonitor.Left &&
                    winRect.Top <= mi.rcMonitor.Top &&
                    winRect.Right >= mi.rcMonitor.Right &&
                    winRect.Bottom >= mi.rcMonitor.Bottom;

                if (coversMonitor && !_fullscreenHidden)
                {
                    _fullscreenHidden = true;
                    Hide();
                }
                else if (!coversMonitor && _fullscreenHidden)
                {
                    _fullscreenHidden = false;
                    Show();
                }
            }
            catch { }
        }

        public void Cleanup()
        {
            if (_fullscreenTimer != null) _fullscreenTimer.Stop();
            if (_toastTimer != null) _toastTimer.Stop();
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
                _trayIcon = null;
            }
            if (_currentTrayHIcon != IntPtr.Zero)
            {
                DestroyIcon(_currentTrayHIcon);
                _currentTrayHIcon = IntPtr.Zero;
            }
        }
    }
}
