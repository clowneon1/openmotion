import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const noop = () => {};
const offline = async () => { throw new Error('Offline smoke test'); };
const root = process.env.HOST_TEST_ROOT;
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
export const app = Object.assign(new EventEmitter(), {
  isPackaged: true,
  getAppPath: () => root,
  getPath: () => process.env.HOME,
  getVersion: () => manifest.version,
  getLocale: () => 'en-US',
  setName: noop,
  setPath: noop,
  setAboutPanelOptions: noop,
  setAsDefaultProtocolClient: () => true,
  requestSingleInstanceLock: () => true,
  isReady: () => true,
  whenReady: async () => {},
});
export const handlers = new Map();
export const ipcMain = Object.assign(new EventEmitter(), {
  handle(channel, handler) {
    if (handlers.has(channel)) throw new Error('Duplicate IPC handler ' + channel);
    handlers.set(channel, handler);
  },
});
export const renderer = new EventEmitter();
export const nativeTheme = new EventEmitter();
export const net = { fetch: offline };
export const session = { defaultSession: Object.assign(new EventEmitter(), { fetch: offline, preconnect: noop }) };
export const Menu = {
  buildFromTemplate: template => template,
  setApplicationMenu(template) { this.template = template; },
};
export const screen = { getAllDisplays: () => [] };
export const safeStorage = { isEncryptionAvailable: () => false };
export const clipboard = {}, crashReporter = {}, dialog = {}, shell = {}, Notification = {};
export const powerSaveBlocker = {
  active: new Set(),
  start() { this.active.add(17); return 17; },
  stop(id) { this.active.delete(id); },
};
export let main;
export class BrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    main = this;
    this.options = options;
    this.contentView = { addChildView: view => { this.overlay = view; }, removeChildView: () => { this.overlay = null; } };
    this.getContentBounds = this.getNormalBounds;
    const mainFrame = { parent: null, url: '' };
    mainFrame.top = mainFrame;
    this.webContents = Object.assign(new EventEmitter(), {
      id: 1, mainFrame, session: session.defaultSession,
      getURL: () => mainFrame.url,
      getZoomFactor: () => 1,
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      setWindowOpenHandler: noop,
      executeJavaScript: async () => {},
      send: (channel, message) => renderer.emit(channel, {}, message),
    });
  }
  show = noop;
  focus = noop;
  async loadURL(url) { this.webContents.mainFrame.url = url; }
  getNormalBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
  isDestroyed() { return false; }
  isMaximized() { return false; }
  isMinimized() { return false; }
  isFullScreen() { return false; }
  isVisible() { return false; }
  isFocused() { return false; }
  setProgressBar(value) { this.progress = value; }
}
export class WebContentsView {
  setBackgroundColor = noop;
  setBounds = noop;
  webContents = Object.assign(new EventEmitter(), {
    loadFile: async () => {},
    executeJavaScript: async () => {},
    isDestroyed: () => false,
    close: noop,
  });
}
