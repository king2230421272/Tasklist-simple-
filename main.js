const { app, BrowserWindow, screen, Tray, Menu, ipcMain } = require('electron');
const path = require('path');
const AutoLaunch = require('auto-launch');

const IS_WINDOWS = process.platform === 'win32';

// 优化：单实例锁，防止多个进程冲突导致缓存写入失败
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

let mainWindow;
let windows = []; // 管理所有窗口
let tray = null;
let windowIdCounter = 0; // 窗口 ID 计数器
const APP_NAME = 'Tasklist';
const windowsById = new Map();

// 优化：禁用 GPU 加速以解决缓存错误并提升极简 UI 的启动速度
app.disableHardwareAcceleration();

// 优化：增加命令行开关，抑制不必要的错误日志
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('ignore-gpu-blacklist');
app.commandLine.appendSwitch('log-level', '3'); // 只显示严重错误
app.commandLine.appendSwitch('no-sandbox'); // 在某些环境下提升启动速度

let isHidden = false;
let hideDirection = null; // 'left', 'right', 'top'
let hideTimer = null; // 鼠标离开后的隐藏计时器
let hoverTimer = null; // 鼠标悬停计时器
let isAnimating = false;
let isPinned = false; // 钉住状态，禁用自动隐藏
const HIDE_THRESHOLD = 10; // 边缘距离阈值（像素）
const HIDE_WIDTH = 10; // 隐藏时显示的宽度
const PEEK_WIDTH = 10; // 悬停时显示的宽度
const HIDE_ANIMATION_DURATION = 100; // 隐藏动画时长（毫秒）
const SHOW_ANIMATION_DURATION = 100; // 展开动画时长（毫秒）
const MOUSE_LEAVE_DELAY = 200 // 鼠标离开后的隐藏延迟（毫秒）

// 自动启动配置（仅打包后启用，避免开发环境启动 Electron）
let autoLauncher = null;

// cubic-bezier 缓动函数 (0.16, 1, 0.3, 1) - macOS 风格
function cubicBezier(t) {
  // cubic-bezier(0.16, 1, 0.3, 1) 的参数化实现
  const p0 = 0, p1 = 0.16, p2 = 0.3, p3 = 1;
  const mt = 1 - t;
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
}

// 计算隐藏边界坐标
function calculateHideBounds(bounds, direction, workArea) {
  const hideBounds = { ...bounds };
  // workArea is absolute ({ x, y, width, height }) so compute hide positions relative to it
  if (direction === 'left') {
    hideBounds.x = workArea.x - bounds.width + HIDE_WIDTH;
    hideBounds.y = bounds.y;
  } else if (direction === 'right') {
    hideBounds.x = workArea.x + workArea.width - HIDE_WIDTH;
    hideBounds.y = bounds.y;
  } else if (direction === 'top') {
    hideBounds.y = workArea.y - bounds.height + HIDE_WIDTH;
    hideBounds.x = bounds.x;
  }
  return hideBounds;
}

// 检查窗口是否靠近屏幕边框
function checkNearEdge(bounds, workArea) {
  return {
    nearLeft: bounds.x < workArea.x + HIDE_THRESHOLD,
    nearRight: bounds.x + bounds.width > workArea.x + workArea.width - HIDE_THRESHOLD,
    nearTop: bounds.y < workArea.y + HIDE_THRESHOLD
  };
}

// 隐藏所有窗口的任务栏图标
function hideAllTaskbarIcons() {
  windowsById.forEach((window) => {
    if (window && !window.isDestroyed()) {
      window.setSkipTaskbar(true);
    }
  });
  // 创建托盘图标（如果还未创建）
  if (!tray) {
    createTray();
  }
}

// 隐藏特定窗口的任务栏图标
function hideTaskbarIcon(event) {
  const senderWindow = event ? BrowserWindow.fromWebContents(event.sender) : mainWindow;
  if (senderWindow && !senderWindow.isDestroyed()) {
    senderWindow.setSkipTaskbar(true);
    if (!tray) {
      createTray();
    }
  }
}

// 显示所有窗口的任务栏图标
function showAllTaskbarIcons() {
  windowsById.forEach((window) => {
    if (window && !window.isDestroyed()) {
      window.setSkipTaskbar(false);
    }
  });
  // 销毁托盘图标
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

// 创建托盘图标
function createTray() {
  const { nativeImage } = require('electron');
  const fs = require('fs');
  
  // 尝试加载图标文件
  const iconPath = path.join(__dirname, 'icon.ico');
  let icon;
  
  if (fs.existsSync(iconPath)) {
    icon = nativeImage.createFromPath(iconPath);
  } else {
    // 如果图标文件不存在，创建一个简单的绿色方形图标
    icon = nativeImage.createEmpty();
  }
  
  tray = new Tray(icon);
  
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示所有窗口',
      click: () => {
        windowsById.forEach((window) => {
          if (window && !window.isDestroyed()) {
            window.show();
            window.focus();
          }
        });
      }
    },
    {
      label: '恢复任务栏图标',
      click: () => {
        showAllTaskbarIcons();
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        app.quit();
      }
    }
  ]);
  
  tray.setContextMenu(contextMenu);
  
  // 点击托盘图标显示所有窗口
  tray.on('click', () => {
    windowsById.forEach((window) => {
      if (window && !window.isDestroyed()) {
        window.show();
        window.focus();
      }
    });
  });
}

// 为窗口设置鼠标检测和隐藏功能
function setupMouseDetection(window) {
  let isMouseInWindow = false;
  let cachedWorkArea = null;
  let lastDisplayCheckTime = 0;
  let windowHideTimer = null;
  let windowHoverTimer = null;
  let windowIsHidden = false;
  let windowHideDirection = null;
  let windowIsPinned = false; // 每个窗口的独立钉住状态
  
  // 将窗口的钉住状态保存到窗口对象上，以便 IPC 处理器可以访问
  window.windowIsPinned = windowIsPinned;
  Object.defineProperty(window, 'windowIsPinned', {
    get() { return windowIsPinned; },
    set(value) { windowIsPinned = value; }
  });
  
  const mouseCheckInterval = setInterval(() => {
    if (!window || window.isDestroyed()) {
      clearInterval(mouseCheckInterval);
      return;
    }

    // 透明无边框窗口在 Windows 上做频繁 setBounds/opacity 动画容易出现命中测试漂移
    // 这里在 hide/show 过程中短暂跳过检测，避免状态抖动导致交互失效
    if (window.__hideShowAnimating) {
      return;
    }
    
    const mousePos = screen.getCursorScreenPoint();
    const bounds = window.getBounds();
    
    // 使用窗口或中心点匹配当前显示器，避免一直使用主显示器
    const display = screen.getDisplayMatching(bounds) || screen.getDisplayNearestPoint({ x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) });
    const workArea = (display && display.workArea) ? display.workArea : screen.getPrimaryDisplay().workArea;
    
    // 检查鼠标是否在窗口内
    const mouseInWindow = mousePos.x >= bounds.x && mousePos.x <= bounds.x + bounds.width &&
                          mousePos.y >= bounds.y && mousePos.y <= bounds.y + bounds.height;
    
    // 鼠标从窗口内移出
    if (isMouseInWindow && !mouseInWindow) {
      isMouseInWindow = false;
      
      if (windowHideTimer) clearTimeout(windowHideTimer);
      
      windowHideTimer = setTimeout(() => {
        const bounds = window.getBounds();
        const display = screen.getDisplayMatching(bounds) || screen.getDisplayNearestPoint({ x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) });
        const workArea = (display && display.workArea) ? display.workArea : screen.getPrimaryDisplay().workArea;
        const { nearLeft, nearRight, nearTop } = checkNearEdge(bounds, workArea);

        // 如果钉住了，不自动隐藏
        if ((nearLeft || nearRight || nearTop) && !windowIsHidden && !windowIsPinned) {
          windowIsHidden = true;
          if (nearLeft) windowHideDirection = 'left';
          else if (nearRight) windowHideDirection = 'right';
          else if (nearTop) windowHideDirection = 'top';
          
          const targetBounds = calculateHideBounds(bounds, windowHideDirection, workArea);
          animateHideWindow(window, targetBounds);
        }
        windowHideTimer = null;
      }, MOUSE_LEAVE_DELAY);
    } else if (!isMouseInWindow && mouseInWindow) {
      // 鼠标进入窗口
      isMouseInWindow = true;
      if (windowHideTimer) {
        clearTimeout(windowHideTimer);
        windowHideTimer = null;
      }
    }
    
    // 检查隐藏边栏
    if (!windowIsHidden) return;

    let isNearEdge = false;
    let direction = null;

    if (windowHideDirection === 'left' && mousePos.x < workArea.x + PEEK_WIDTH && mousePos.y >= bounds.y && mousePos.y <= bounds.y + bounds.height) {
      isNearEdge = true;
      direction = 'left';
    } else if (windowHideDirection === 'right' && mousePos.x > workArea.x + workArea.width - PEEK_WIDTH && mousePos.y >= bounds.y && mousePos.y <= bounds.y + bounds.height) {
      isNearEdge = true;
      direction = 'right';
    } else if (windowHideDirection === 'top' && mousePos.y < workArea.y + PEEK_WIDTH && mousePos.x >= bounds.x && mousePos.x <= bounds.x + bounds.width) {
      isNearEdge = true;
      direction = 'top';
    }

    if (isNearEdge && !windowHoverTimer) {
      windowHoverTimer = true;
      let fullBounds = { ...bounds };
      if (direction === 'left') {
        fullBounds.x = workArea.x;
      } else if (direction === 'right') {
        fullBounds.x = workArea.x + workArea.width - bounds.width;
      } else if (direction === 'top') {
        fullBounds.y = workArea.y;
      }
      animateShowWindow(window, fullBounds, direction);
      windowIsHidden = false;
      windowHideDirection = null;
    } else if (!isNearEdge && windowHoverTimer) {
      windowHoverTimer = null;
      const hideBounds = calculateHideBounds(bounds, windowHideDirection, workArea);
      animateHideWindow(window, hideBounds);
    }
  }, 100);

  // 窗口关闭清理
  window.on('closed', () => {
    clearInterval(mouseCheckInterval);
    if (windowHideTimer) clearTimeout(windowHideTimer);
  });
}

// 为特定窗口隐藏动画
function animateHideWindow(window, targetBounds) {
  if (!window || window.isDestroyed()) return;

  // 避免 hide/show 动画重叠：重叠的 setBounds/setOpacity 可能导致交互失效/焦点丢失
  if (window.__hideShowAnimInterval) {
    clearInterval(window.__hideShowAnimInterval);
    window.__hideShowAnimInterval = null;
  }

  window.__hideShowAnimating = true;

  // Windows：尽量避免多步动画（透明窗体 hit-test 容易漂）
  if (IS_WINDOWS) {
    try {
      const startBounds = window.getBounds();
      window.setBounds({
        x: targetBounds.x,
        y: targetBounds.y,
        width: startBounds.width,
        height: startBounds.height
      }, false);
      // Windows 上对透明窗口频繁 setOpacity 容易导致点击区域偏移/失效
    } finally {
      window.__hideShowAnimating = false;
    }
    return;
  }
  
  const startBounds = window.getBounds();
  const steps = 10;
  const stepDuration = HIDE_ANIMATION_DURATION / steps;
  let currentStep = 0;

  const animationInterval = setInterval(() => {
    if (!window || window.isDestroyed()) {
      clearInterval(animationInterval);
      return;
    }
    
    currentStep++;
    const linearProgress = currentStep / steps;
    const progress = cubicBezier(linearProgress);

    // 只做位移 + 透明度变化：避免频繁 resize 导致 Windows/Electron 命中测试坐标漂移
    const newX = Math.round(startBounds.x + (targetBounds.x - startBounds.x) * progress);
    const newY = Math.round(startBounds.y + (targetBounds.y - startBounds.y) * progress);
    window.setBounds({
      x: newX,
      y: newY,
      width: startBounds.width,
      height: startBounds.height
    });
    window.setOpacity(1 - progress);
    
    if (currentStep >= steps) {
      clearInterval(animationInterval);
      if (window && !window.isDestroyed()) {
        window.__hideShowAnimInterval = null;
        window.__hideShowAnimating = false;
      }
      window.setBounds(targetBounds);
      window.setOpacity(0);
    }
  }, stepDuration);

  window.__hideShowAnimInterval = animationInterval;
}

// 为特定窗口展开动画
function animateShowWindow(window, targetBounds, direction) {
  if (!window || window.isDestroyed()) return;

  // 避免与隐藏动画重叠
  if (window.__hideShowAnimInterval) {
    clearInterval(window.__hideShowAnimInterval);
    window.__hideShowAnimInterval = null;
  }

  window.__hideShowAnimating = true;

  const stabilizeAfterShow = () => {
    if (!window || window.isDestroyed()) return;
    // 重新应用一次 bounds，尽量修复 Windows 上的点击偏移/无响应
    window.setBounds(targetBounds, false);
    // 再延迟一次，给 DWM/Chromium 一帧时间完成命中测试区域更新
    setTimeout(() => {
      if (!window || window.isDestroyed()) return;
      window.setBounds(targetBounds, false);

      // 关键：轻微 resize 触发 Windows 重新计算输入区域（+1 再还原）
      try {
        const b = window.getBounds();
        window.setSize(b.width + 1, b.height, false);
        window.setSize(b.width, b.height, false);
        window.setBounds(targetBounds, false);
      } catch (_) {
        // ignore
      }

      try {
        if (window.webContents && typeof window.webContents.invalidate === 'function') {
          window.webContents.invalidate();
        }
        if (window.webContents && typeof window.webContents.focus === 'function') {
          window.webContents.focus();
        }
      } catch (_) {
        // ignore
      }
      window.focus();
      window.__hideShowAnimating = false;
    }, 30);
  };

  // Windows：避免多步动画
  if (IS_WINDOWS) {
    window.setBounds(targetBounds, false);
    // Windows 上对透明窗口频繁 setOpacity 容易导致点击区域偏移/失效
    window.show();
    window.focus();
    stabilizeAfterShow();
    return;
  }

  const startBounds = window.getBounds();
  const steps = 10;
  const stepDuration = SHOW_ANIMATION_DURATION / steps;
  let currentStep = 0;

  const animationInterval = setInterval(() => {
    if (!window || window.isDestroyed()) {
      clearInterval(animationInterval);
      return;
    }
    
    currentStep++;
    const linearProgress = currentStep / steps;
    const progress = cubicBezier(linearProgress);

    const newX = Math.round(startBounds.x + (targetBounds.x - startBounds.x) * progress);
    const newY = Math.round(startBounds.y + (targetBounds.y - startBounds.y) * progress);
    window.setBounds({
      x: newX,
      y: newY,
      width: targetBounds.width,
      height: targetBounds.height
    });
    window.setOpacity(progress);

    if (currentStep >= steps) {
      clearInterval(animationInterval);
      if (window && !window.isDestroyed()) {
        window.__hideShowAnimInterval = null;
      }
      window.setBounds(targetBounds);
      window.setOpacity(1);
      window.setAlwaysOnTop(true);
      window.focus();
      setTimeout(() => {
        if (!window.isDestroyed()) {
          window.setAlwaysOnTop(false);
        }
      }, 500);

      stabilizeAfterShow();
    }
  }, stepDuration);

  window.__hideShowAnimInterval = animationInterval;
}

// 创建窗口
function createWindow() {
  // 根据屏幕尺寸动态调整窗口大小
  const displays = screen.getAllDisplays();
  const primaryDisplay = displays[0];
  const screenWidth = primaryDisplay.workArea.width;
  
  // 响应式窗口尺寸
  let windowWidth = 250;
  let windowHeight = 350;
  
  if (screenWidth < 480) {
    // 小屏幕设备（手机）- 全屏或接近全屏
    windowWidth = Math.min(screenWidth - 20, 480);
    windowHeight = Math.min(primaryDisplay.workArea.height - 40, 800);
  } else if (screenWidth < 768) {
    // 中等屏幕设备（平板）
    windowWidth = Math.min(screenWidth - 40, 600);
    windowHeight = Math.min(primaryDisplay.workArea.height - 60, 700);
  } else {
    // 大屏幕设备（桌面）
    windowWidth = 320;
    windowHeight = 450;
  }
  
  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    resizable: true,
    minimizable: true,
    maximizable: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  // 为主窗口分配 ID
  const windowId = windowIdCounter++;
  mainWindow.windowId = windowId;
  windowsById.set(windowId.toString(), mainWindow);
  
  // 加载任务清单页面，传递窗口 ID
  mainWindow.loadFile('app.html', { query: { windowId: windowId.toString() } });

  // 页面加载完成后显示窗口
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // 创建应用菜单（包含隐藏图标功能）
  const appMenu = Menu.buildFromTemplate([
    {
      label: '应用',
      submenu: [
        {
          label: '隐藏此图标到托盘',
          click: () => {
            hideTaskbarIcon();
          }
        },
        { type: 'separator' },
        {
          label: '退出',
          click: () => {
            app.quit();
          }
        }
      ]
    }
  ]);
  mainWindow.setMenu(appMenu);

  setupMouseDetection(mainWindow);

  mainWindow.on('closed', () => {
    windowsById.delete(windowId.toString());
  });
}

// IPC 处理：隐藏任务栏图标
ipcMain.on('hide-taskbar-icon', () => {
  hideTaskbarIcon();
});

// IPC 处理：最小化当前窗口（适用于所有清单窗口）
ipcMain.on('minimize-window', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed()) {
    win.minimize();
  }
});

// IPC 处理：设置钉住状态
ipcMain.on('set-pinned', (event, pinned) => {
  // 获取发送消息的窗口
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  if (senderWindow && senderWindow.windowIsPinned !== undefined) {
    senderWindow.windowIsPinned = pinned;
  }
});

// IPC 处理：创建新窗口（返回 windowId，方便渲染进程创建对应的清单条目）
ipcMain.handle('create-new-window', () => {
  const windowId = Date.now().toString();
  openWindowById(windowId);
  return windowId;
});

// IPC 处理：聚焦指定窗口
ipcMain.on('focus-window', (event, targetId) => {
  const target = windowsById.get(String(targetId));
  if (target && !target.isDestroyed()) {
    target.show();
    target.focus();
  }
});

// IPC 处理：打开/创建指定 ID 的窗口
ipcMain.on('open-window', (event, targetId) => {
  const target = windowsById.get(String(targetId));
  if (target && !target.isDestroyed()) {
    target.show();
    target.focus();
  } else {
    // 如果窗口不存在，则根据 windowId 重新创建
    openWindowById(targetId);
  }
});

// 统一的窗口创建/打开逻辑
function openWindowById(windowId) {
  const displays = screen.getAllDisplays();
  const primaryDisplay = displays[0];
  const screenWidth = primaryDisplay.workArea.width;
  
  let windowWidth = 320;
  let windowHeight = 450;
  
  if (screenWidth < 480) {
    windowWidth = Math.min(screenWidth - 20, 480);
    windowHeight = Math.min(primaryDisplay.workArea.height - 40, 800);
  } else if (screenWidth < 768) {
    windowWidth = Math.min(screenWidth - 40, 600);
    windowHeight = Math.min(primaryDisplay.workArea.height - 60, 700);
  }
  
  // 获取当前所有窗口，用于计算偏移
  const activeWindows = Array.from(windowsById.values());
  let offsetX = 0;
  let offsetY = 0;
  if (activeWindows.length > 0) {
    offsetX = activeWindows.length * 30;
    offsetY = activeWindows.length * 30;
  }

  const newWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: offsetX > 200 ? 50 : undefined, // 简单偏移，防止堆叠
    y: offsetY > 200 ? 50 : undefined,
    resizable: true,
    minimizable: true,
    maximizable: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  
  if (offsetX <= 200) {
    const currentBounds = newWindow.getBounds();
    newWindow.setBounds({
        x: currentBounds.x + offsetX,
        y: currentBounds.y + offsetY,
        width: currentBounds.width,
        height: currentBounds.height
    });
  }

  newWindow.windowId = windowId;
  windowsById.set(windowId.toString(), newWindow);
  
  // 加载任务清单页面，传递窗口 ID
  newWindow.loadFile('app.html', { query: { windowId: windowId.toString() } });
  
  newWindow.once('ready-to-show', () => {
    newWindow.show();
  });
  
  // 添加到窗口列表
  windows.push(newWindow);
  
  // 为新窗口设置鼠标检测和隐藏功能
  setupMouseDetection(newWindow);
  
  // 窗口关闭时从列表中移除
  newWindow.on('closed', () => {
    const index = windows.indexOf(newWindow);
    if (index > -1) {
      windows.splice(index, 1);
    }
    windowsById.delete(windowId.toString());
  });
}

// 应用启动逻辑
app.on('ready', () => {
  createWindow();

  // 启用自动启动（只在打包后）
  if (app.isPackaged) {
    autoLauncher = new AutoLaunch({ name: APP_NAME, path: process.execPath });
    autoLauncher.isEnabled().then(enabled => {
      if (!enabled) autoLauncher.enable();
    });
  }
});

// 关闭所有窗口时退出
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 点击 Dock 图标重启窗口（macOS）
app.on('activate', () => {
  if (mainWindow === null) createWindow();
});