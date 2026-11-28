import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {LiquidGlassDock} from './dock.js';

export default class LiquidGlassDockExtension extends Extension {
    enable() {
        this._dock = new LiquidGlassDock(this.getSettings());
        this._dock.enable();
    }

    disable() {
        this._dock?.destroy();
        this._dock = null;
    }
}
