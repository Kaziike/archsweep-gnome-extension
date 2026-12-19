import Clutter from 'gi://Clutter';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

export function getShellMajor() {
    const parsed = Number.parseInt(String(Config.PACKAGE_VERSION).split('.')[0], 10);
    return Number.isNaN(parsed) ? 46 : parsed;
}

export function getBoxLayoutParams(vertical) {
    if (getShellMajor() >= 48) {
        return {
            orientation: vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
        };
    }
    return { vertical };
}

export function setScrollChild(scrollView, child) {
    if (typeof scrollView.set_child === 'function')
        scrollView.set_child(child);
    else if (typeof scrollView.add_actor === 'function')
        scrollView.add_actor(child);
    else
        scrollView.add_child(child);
}
