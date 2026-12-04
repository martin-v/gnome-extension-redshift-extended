import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const COLOR = ['org.gnome.SettingsDaemon.Color', '/org/gnome/SettingsDaemon/Color',
    'org.gnome.SettingsDaemon.Color'];
const SCREEN = ['org.gnome.SettingsDaemon.Power', '/org/gnome/SettingsDaemon/Power',
    'org.gnome.SettingsDaemon.Power.Screen'];

function dbusCall(service, method, parameters, replyType) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(service[0], service[1], 'org.freedesktop.DBus.Properties',
            method, parameters, replyType, Gio.DBusCallFlags.NONE, 3000, null,
            (connection, result) => {
                try {
                    resolve(connection.call_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
    });
}

async function getProperty(service, property) {
    const result = await dbusCall(service, 'Get',
        new GLib.Variant('(ss)', [service[2], property]), new GLib.VariantType('(v)'));
    return result.get_child_value(0).get_variant().deep_unpack();
}

async function setProperty(service, property, type, value) {
    await dbusCall(service, 'Set',
        new GLib.Variant('(ssv)', [service[2], property, new GLib.Variant(type, value)]),
        null);
}

function dbusMethodCall(interfaceName, method, parameters, replyType) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(COLOR[0], COLOR[1], interfaceName,
            method, parameters, replyType, Gio.DBusCallFlags.NONE, 3000, null,
            (connection, result) => {
                try {
                    resolve(connection.call_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
    });
}

function dateKey(date) {
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function hourToMinutes(hour) {
    return Math.round(((hour % 24) + 24) % 24 * 60);
}

export default class RedshiftExtended extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._color = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.color'});
        this._enabled = true;
        this._busy = false;
        this._pending = false;
        this._previewActive = this._settings.get_boolean('preview-targets');
        this._settings.set_boolean('preview-targets', false);
        this._settings.set_string('preview-status', 'Ready');
        this._settingsChangedId = this._settings.connect('changed', (_, key) => {
            if (['preview-targets', 'target-temperature', 'target-brightness',
                'fade-start-time', 'target-time'].includes(key))
                this._tick();
        });
        this._schedule = null;
        this._scheduleReadAt = 0;
        this._scheduleChangedId = this._color.connect('changed', (_, key) => {
            if (['night-light-schedule-automatic', 'night-light-schedule-from',
                'night-light-schedule-to'].includes(key))
                this._schedule = null;
        });
        this._lastCheck = new Date();
        this._tick();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        this._enabled = false;
        GLib.source_remove(this._timer);
        this._color.disconnect(this._scheduleChangedId);
        this._settings.disconnect(this._settingsChangedId);
        this._settings.set_boolean('preview-targets', false);
        if (!this._busy)
            this._endPreview().catch(error => console.error(`Redshift Extended: ${error.message}`));
    }

    async _tick() {
        if (this._busy) {
            this._pending = true;
            return;
        }
        this._busy = true;
        try {
            const now = new Date();
            await this._resetAtNoon(now);
            if (this._enabled) {
                const preview = this._settings.get_boolean('preview-targets');
                if (preview !== this._previewActive) {
                    this._settings.set_string('preview-status',
                        preview ? 'Applying preview…' : 'Restoring previous settings…');
                    if (preview)
                        await this._beginPreview();
                    else
                        await this._endPreview();
                    this._previewActive = preview;
                }
            }
            if (this._enabled)
                await this._update(now);
        } catch (error) {
            console.error(`Redshift Extended: ${error.message}`);
            if (this._settings.get_boolean('preview-targets'))
                this._settings.set_string('preview-status', `Preview failed: ${error.message}`.slice(0, 200));
        } finally {
            this._busy = false;
            if (!this._enabled)
                await this._endPreview().catch(error => console.error(`Redshift Extended: ${error.message}`));
            else if (this._pending) {
                this._pending = false;
                this._tick();
            }
        }
    }

    async _resetAtNoon(now) {
        let noon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
        if (now < noon)
            noon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
        const inNoonMinute = now.getHours() === 12 && now.getMinutes() === 0;
        const crossedNoon = this._lastCheck < noon && now >= noon;
        if (this._settings.get_boolean('reactivate-at-noon') && (inNoonMinute || crossedNoon) &&
            this._settings.get_string('last-noon-reset') !== dateKey(noon)) {
            this._color.set_boolean('night-light-enabled', true);
            await setProperty(COLOR, 'DisabledUntilTomorrow', 'b', false);
            this._settings.set_string('last-noon-reset', dateKey(noon));
        }
        this._lastCheck = now;
    }

    async _update(now) {
        const preview = this._previewActive;
        let progress = 1;
        if (!preview) {
            const schedule = await this._getSchedule();
            const start = hourToMinutes(schedule.from);
            const end = hourToMinutes(schedule.to);
            const duration = (end - start + 1440) % 1440 || 1440;
            const currentTime = now.getHours() * 60 + now.getMinutes();
            const elapsed = (currentTime - start + 1440) % 1440;
            const fadeStart = this._settings.get_int('fade-start-time');
            const targetTime = this._settings.get_int('target-time');
            const fadeOffset = (fadeStart - start + 1440) % 1440;
            const targetOffset = (targetTime - start + 1440) % 1440;
            if (elapsed >= duration || fadeOffset >= duration ||
                targetOffset >= duration || targetOffset <= fadeOffset ||
                elapsed < fadeOffset) {
                await this._restore();
                return;
            }
            progress = Math.min((elapsed - fadeOffset) / (targetOffset - fadeOffset), 1);
        }

        if (preview)
            await this._forceNightLight();
        let original = this._settings.get_uint('original-temperature');
        if (original === 0) {
            original = this._color.get_uint('night-light-temperature');
            this._settings.set_uint('original-temperature', original);
        }
        const targetTemperature = this._settings.get_uint('target-temperature');
        const temperature = Math.round(original +
            ((preview ? targetTemperature : Math.min(original, targetTemperature)) - original) * progress);
        this._color.set_uint('night-light-temperature', temperature);
        this._settings.set_uint('applied-temperature', temperature);

        try {
            const current = await getProperty(SCREEN, 'Brightness');
            if (!this._enabled || current < 0 || current > 100)
                return;
            let brightness = this._settings.get_int('original-brightness');
            if (brightness < 0) {
                brightness = current;
                this._settings.set_int('original-brightness', brightness);
            }
            const targetBrightness = this._settings.get_int('target-brightness');
            const value = Math.round(brightness +
                ((preview ? targetBrightness : Math.min(brightness, targetBrightness)) - brightness) * progress);
            if (value !== current)
                await setProperty(SCREEN, 'Brightness', 'i', value);
            this._settings.set_int('applied-brightness', value);
            if (preview)
                this._settings.set_string('preview-status', 'Preview active');
        } catch (error) {
            if (!this._brightnessUnavailable)
                console.warn(`Redshift Extended: screen brightness unavailable: ${error.message}`);
            this._brightnessUnavailable = true;
            if (preview)
                this._settings.set_string('preview-status',
                    `Color preview active; screen brightness unavailable: ${error.message}`.slice(0, 200));
        }
    }

    async _getSchedule() {
        const now = GLib.get_monotonic_time();
        if (this._schedule && now - this._scheduleReadAt < 300000000)
            return this._schedule;

        const automatic = this._color.get_boolean('night-light-schedule-automatic');
        let from = this._color.get_double('night-light-schedule-from');
        let to = this._color.get_double('night-light-schedule-to');
        if (automatic) {
            try {
                from = await getProperty(COLOR, 'Sunset');
                to = await getProperty(COLOR, 'Sunrise');
                if (!(from > 0 && to > 0)) {
                    from = this._color.get_double('night-light-schedule-from');
                    to = this._color.get_double('night-light-schedule-to');
                }
            } catch (error) {
                console.warn(`Redshift Extended: could not read GNOME's sunrise and sunset: ${error.message}`);
            }
        }

        this._schedule = {from, to};
        this._scheduleReadAt = now;
        return this._schedule;
    }

    async _beginPreview() {
        if (!this._settings.get_boolean('preview-night-light-state-saved')) {
            const enabled = this._color.get_boolean('night-light-enabled');
            const disabledUntilTomorrow = await getProperty(COLOR, 'DisabledUntilTomorrow');
            this._settings.set_boolean('preview-original-night-light-enabled', enabled);
            this._settings.set_boolean('preview-original-disabled-until-tomorrow', disabledUntilTomorrow);
            this._settings.set_boolean('preview-night-light-state-saved', true);
        }

        await setProperty(COLOR, 'DisabledUntilTomorrow', 'b', false);
        this._color.set_boolean('night-light-enabled', true);
        await this._forceNightLight();
    }

    async _forceNightLight() {
        try {
            await dbusMethodCall(COLOR[2], 'NightLightPreview', new GLib.Variant('(u)', [120]), null);
        } catch (error) {
            console.warn(`Redshift Extended: could not force Night Light: ${error.message}`);
        }
    }

    async _endPreview() {
        await this._restore();

        if (this._settings.get_boolean('preview-night-light-state-saved')) {
            const enabled = this._settings.get_boolean('preview-original-night-light-enabled');
            const disabledUntilTomorrow =
                this._settings.get_boolean('preview-original-disabled-until-tomorrow');
            this._color.set_boolean('night-light-enabled', enabled);
            await setProperty(COLOR, 'DisabledUntilTomorrow', 'b', disabledUntilTomorrow);
            this._settings.set_boolean('preview-night-light-state-saved', false);
        }
        this._previewActive = false;
        this._settings.set_string('preview-status', 'Preview stopped; schedule resumed');
    }

    async _restore() {
        const original = this._settings.get_uint('original-temperature');
        const applied = this._settings.get_uint('applied-temperature');
        if (original !== 0) {
            if (this._color.get_uint('night-light-temperature') === applied)
                this._color.set_uint('night-light-temperature', original);
            this._settings.set_uint('original-temperature', 0);
            this._settings.set_uint('applied-temperature', 0);
        }

        const brightness = this._settings.get_int('original-brightness');
        const last = this._settings.get_int('applied-brightness');
        if (brightness >= 0) {
            try {
                const current = await getProperty(SCREEN, 'Brightness');
                if (current === last && current !== brightness)
                    await setProperty(SCREEN, 'Brightness', 'i', brightness);
                this._settings.set_int('original-brightness', -1);
                this._settings.set_int('applied-brightness', -1);
            } catch (error) {
                if (!this._brightnessUnavailable)
                    console.warn(`Redshift Extended: screen brightness unavailable: ${error.message}`);
                this._brightnessUnavailable = true;
            }
        }
    }
}
