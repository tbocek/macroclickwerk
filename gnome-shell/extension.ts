// Macroclickwerk: record, edit and replay input macros with optional screen-aware
// conditions. The shell side owns all control flow; the daemon only injects and
// observes evdev events.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { ConditionEvaluator, type EvaluationTrace } from './src/conditions.js';
import { DaemonClient } from './src/daemon.js';
import { MacroRunner, Turn, type FinishReason, type RunningStep } from './src/runner.js';
import { Recorder, acceleratorToEvdevCodes } from './src/recorder.js';
import { MacroStore, type Config } from './src/store.js';
import { starterMacro } from './src/starter.js';
import { LIVE_PATH, LIVE_XML } from './src/live.js';
import {
    childLists, collectionName, describeStep, findStep, lastPointerEndpoint, reachesEnd,
    macroLive, resolveRecordTarget, resolveRunStart, type LlmCondition, type Macro, type RecordTarget, type Region, type Step,
} from './src/model.js';
import { clearProblems, onProblemsChanged, problemCount, reportProblem } from './src/problems.js';
import { TriggerEngine, parseTriggers } from './src/triggers.js';
import { MacroPopup } from './ui/popup.js';
import { cancelPick, clearMarker, flashRegion, pickRegion, showMarker } from './ui/overlay.js';
import { captureRegion } from './src/screenshot.js';
import { averageColor, formatColor } from './src/colours.js';

const KEYBINDINGS = [
    'run-macro', 'record-toggle', 'capture-step', 'panic-stop',
];

/**
 * How often the running position is written to settings. A loop body with no
 * waits in it changes step thousands of times a second; the editor only needs to
 * keep up with the eye.
 */
const RUNNING_PUBLISH_MS = 100;

/**
 * How long to let the screen become what it will be before a colour is read
 * off it. Something has just been asked to get out of the way — the
 * preferences window, or the picker's own dimmed overlay — and neither is gone
 * in the frame that asked. Sampling too early reads the thing that was leaving.
 */
const SETTLE_BEFORE_SAMPLE_MS = 250;

/** How long a pick shows you what it just took. */
const PICK_CONFIRM_MS = 1000;

function settle(ms: number): Promise<void> {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

/** Where preferences wants a captured step to land. */
interface CaptureTarget {
    serial: number;
    macroId?: string;
    parentStepId?: string | null;
    listKey?: string | null;
}

/** Every extension's settings window is a window of this application. */
function isSettingsWindow(window: Meta.Window): boolean {
    return window.get_wm_class() === 'org.gnome.Shell.Extensions'
        || window.get_gtk_application_id() === 'org.gnome.Shell.Extensions';
}

export default class MacroclickwerkExtension extends Extension {
    private _settings?: Gio.Settings;
    private _store?: MacroStore;
    private _daemon?: DaemonClient;
    private _evaluator?: ConditionEvaluator;
    /**
     * One runner per macro, made when that macro first runs and kept afterwards.
     * Several can be going at once — every enabled macro starts together — and
     * they take turns, because there is one pointer, one keyboard and one
     * daemon between them: see `Turn`.
     */
    private _runners = new Map<string, MacroRunner>();
    /** Whose turn it is to act, shared by every runner — see `Turn`. */
    private _turn = new Turn();
    /**
     * Macros a `start` step asked for while they were already running, mapped
     * to the step the new run should begin at ('' for the top). A run cannot
     * begin before the last one has unwound, so the entry waits here until
     * that run reports itself finished.
     */
    private _restarting = new Map<string, string>();
    /**
     * Macros just stopped because they were edited mid-run, waiting to be named
     * in the next publish so the editor can say why rather than letting the
     * highlight vanish on its own, which reads as a crash.
     */
    private _stoppedByEdit = new Set<string>();
    private _recorder?: Recorder;
    private _triggers?: TriggerEngine;
    private _popup?: MacroPopup;
    private _indicator?: PanelMenu.Button;
    private _icon?: St.Icon;
    private _boundKeys: string[] = [];
    private _menuOpen = false;
    /** What the last daemon check complained about, '' when it was healthy. */
    private _lastDaemonComplaint = '';
    private _settingsChangedId = 0;
    private _storeUnsubscribe?: () => void;
    private _problemsUnsubscribe?: () => void;
    private _runningPaths = new Map<string, RunningStep[]>();
    private _publishSourceId = 0;
    /** On the session bus while enabled: see `src/live.ts`. */
    private _live: Gio.DBusExportedObject | null = null;

    enable(): void {
        this._settings = this.getSettings();
        // Fresh with every enable: runs left over from the last one may still
        // be giving theirs back.
        this._turn = new Turn();

        this._store = new MacroStore(this._settings);
        if (this._store.macros.length === 0) {
            const macro = starterMacro();
            this._store.addMacro(macro);
            this._store.activeMacroId = macro.id;
        }

        // Where runs are, for an open editor: see `src/live.ts`.
        this._live = Gio.DBusExportedObject.wrapJSObject(LIVE_XML, {
            GetRunningSteps: () => this._runningJson(),
        });
        this._live.export(Gio.DBus.session, LIVE_PATH);

        const config = this._store.config;
        this._daemon = new DaemonClient(config.controlSocket, config.eventSocket);
        this._evaluator = new ConditionEvaluator(config, trace => this._onTrace(trace), flashRegion, clearMarker);
        this._recorder = new Recorder(this._daemon, config, {
            onStatus: text => this._onStatus(text),
            onError: error => {
                reportProblem('Recording', `the recording stopped: ${error.message}`, {
                    hint: 'Anything after this point was not recorded. Check that the macroclickwerk ' +
                        'service is running: systemctl status macroclickwerk.',
                    error,
                });
                Main.notify('Macroclickwerk', `Recording stopped: ${error.message}`);
            },
            onBusyChanged: () => this._updateIcon(),
            aimedAtSettings: keys => keys ? this._settingsWindowFocused() : this._settingsWindowUnderPointer(),
        });

        this._triggers = new TriggerEngine(this._daemon, config.eventSocket, {
            // The same as the keyboard shortcut for it, from a button.
            command: action => this._onShortcut(
                action === 'record' ? 'record-toggle' : action === 'capture' ? 'capture-step' : 'panic-stop'),
            control: (action, macroId) => {
                if (macroId !== '') {
                    this._runOneMacro({ macroId, action });
                    return;
                }
                // No macro named: the trigger drives everything that is
                // switched on — a physical run/pause toggle or stop-all button.
                if (action === 'run') {
                    this._runEnabled();
                } else if (action === 'pause') {
                    this._pauseAll();
                } else {
                    this._stopAll();
                }
            },
        });
        this._triggers.setTriggers(parseTriggers(this._settings.get_string('triggers')));

        this._buildIndicator();

        // A problem filed while the menu is shut has to show somewhere, or the
        // popup only helps people who already suspect something is wrong.
        this._problemsUnsubscribe = onProblemsChanged(() => this._updateIcon());
        this._updateIcon();

        this._storeUnsubscribe = this._store.onChanged((external, changed) => {
            if (external) {
                this._stopEditedRuns(changed);
                this._stopSwitchedOffRuns();
            }
            this._forgetDeletedRunners();
            this._popup?.refresh();
        });
        this._settingsChangedId = this._settings.connect('changed', (_settings, key) => {
            this._onSettingChanged(key);
        });

        for (const name of KEYBINDINGS) {
            Main.wm.addKeybinding(
                name,
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.ALL,
                () => this._onShortcut(name),
            );
            this._boundKeys.push(name);
        }

        this._updateIgnoredRecordingKeys();
        this._popup?.refresh();

        // Asked once at startup rather than only when the menu opens: a daemon
        // that is not running is the single most common reason for macroclickwerk
        // doing nothing at all, and the warning icon is what points at it.
        void this._checkDaemon();
    }

    disable(): void {
        for (const name of this._boundKeys) {
            Main.wm.removeKeybinding(name);
        }
        this._boundKeys = [];

        if (this._publishSourceId) {
            GLib.source_remove(this._publishSourceId);
            this._publishSourceId = 0;
        }
        this._runningPaths.clear();
        this._publishRunningPaths();
        this._live?.unexport();
        this._live = null;

        // Runs and checks first, so nothing still under way draws again
        // after the marker is cleared.
        this._restarting.clear();
        for (const runner of this._runners.values()) {
            runner.stop();
        }
        this._runners.clear();
        this._evaluator?.destroy();
        cancelPick();
        clearMarker();
        // Nothing is recording once we are gone; a stale "yes" here would leave
        // the editor painted red until the next recording corrected it.
        if (this._settings?.get_string('recording')) {
            this._settings.set_string('recording', '');
        }
        this._recorder?.cancel();
        this._triggers?.destroy();
        this._recorder?.destroy();
        this._popup?.destroy();
        this._indicator?.destroy();

        if (this._settings && this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
        }
        this._settingsChangedId = 0;
        this._storeUnsubscribe?.();
        this._problemsUnsubscribe?.();
        this._problemsUnsubscribe = undefined;
        // The list belongs to the popup that is going away with us; a locked
        // screen or a disable/enable cycle should not resurrect old failures.
        clearProblems();
        this._store?.destroy();

        this._triggers = undefined;
        this._recorder = undefined;
        this._evaluator = undefined;
        this._daemon = undefined;
        this._store = undefined;
        this._popup = undefined;
        this._indicator = undefined;
        this._icon = undefined;
        this._settings = undefined;
    }

    // --- UI ----------------------------------------------------------------

    private _buildIndicator(): void {
        const indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
        this._icon = new St.Icon({
            icon_name: 'input-mouse-symbolic',
            style_class: 'system-status-icon',
        });
        indicator.add_child(this._icon);

        this._popup = new MacroPopup({
            store: this._store!,
            runningMacroIds: () => this._runningMacros().map(([id]) => id),
            isPaused: () => this._runningMacros().some(([, runner]) => runner.paused),
            isRecording: () => this._recorder?.recording ?? false,
            resumeStep: () => this._settings?.get_string('record-into') ?? '',
            onEnabledChanged: enabled => {
                if (enabled) {
                    this._runEnabled();
                } else {
                    this._pauseAll();
                }
            },
            onStop: () => this._stopAll(),
            onOpenPreferences: () => {
                this._indicator?.menu.close(true);
                this.openPreferences();
            },
        });

        if (indicator.menu instanceof PopupMenu.PopupMenu) {
            this._popup.addTo(indicator.menu);
            indicator.menu.connectObject('open-state-changed', (_menu: PopupMenu.PopupMenu, isOpen: boolean) => {
                this._menuOpen = isOpen;
                if (isOpen) {
                    this._popup?.refresh();
                    void this._checkDaemon();
                }
            }, this);
        }

        Main.panel.addToStatusArea(this.uuid, indicator);
        this._indicator = indicator;
    }

    /**
     * True while the menu is open and the pointer is within it. Measured against
     * the menu's allocation rather than by listening for hover events: making the
     * menu reactive enough to emit those intercepted the clicks meant for it.
     */
    private _isPointerOverMenu(): boolean {
        if (!this._menuOpen) {
            return false;
        }
        const actor = this._indicator?.menu.actor;
        if (!actor) {
            return false;
        }
        const [left, top] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();
        const [x, y] = global.get_pointer();
        return x >= left && x <= left + width && y >= top && y <= top + height;
    }

    private _updateIcon(): void {
        if (!this._icon) {
            return;
        }
        const problems = problemCount() > 0;
        // `busy`, not `recording`: waiting for a single click from the Record
        // button in preferences is just as much "we are watching your input" as
        // a whole macro recording, and reads the same way in the panel.
        if (this._recorder?.busy) {
            this._icon.icon_name = 'media-record-symbolic';
            this._icon.add_style_class_name('macroclickwerk-recording');
        } else if (this._runningMacros().length > 0) {
            this._icon.icon_name = 'media-playback-start-symbolic';
            this._icon.remove_style_class_name('macroclickwerk-recording');
        } else if (problems) {
            // Only when nothing is happening: a running macro reporting a
            // recoverable failure should still read as running.
            this._icon.icon_name = 'dialog-warning-symbolic';
            this._icon.remove_style_class_name('macroclickwerk-recording');
        } else {
            this._icon.icon_name = 'input-mouse-symbolic';
            this._icon.remove_style_class_name('macroclickwerk-recording');
        }

        if (problems) {
            this._icon.add_style_class_name('macroclickwerk-problem-icon');
        } else {
            this._icon.remove_style_class_name('macroclickwerk-problem-icon');
        }

        // The editor is usually the window you are looking at while this
        // happens, and it cannot see the panel icon from over there.
        const state = this._recorder?.recording ? 'macro' : this._recorder?.busy ? 'capture' : '';
        if (this._settings && this._settings.get_string('recording') !== state) {
            this._settings.set_string('recording', state);
        }
        // The popup keeps its own subscription, so the list is already current.
    }

    private _onStatus(text: string): void {
        this._popup?.setDetail(text);
    }

    private _onTrace(trace: EvaluationTrace): void {
        const text = `${trace.condition} → ${trace.result ? 'yes' : 'no'}${trace.detail ? ` (${trace.detail})` : ''}`;
        this._popup?.setDetail(text);
    }

    private _onRunningChanged(): void {
        this._updateIcon();
        this._popup?.refresh();
    }

    /**
     * Where a runner is, as the chain of steps it is inside. The popup shows it
     * as a breadcrumb; preferences, which is a different process, reads the ids
     * off a settings key and highlights the matching rows. One chain per running
     * macro, because there can be several at once.
     */
    private _onStepsChanged(macroId: string, path: RunningStep[]): void {
        if (path.length === 0) {
            this._runningPaths.delete(macroId);
        } else {
            this._runningPaths.set(macroId, path);
        }
        this._popup?.setDetail(this._breadcrumb());

        if (this._publishSourceId) {
            return; // a write is already due; it will pick up this path
        }
        this._publishSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RUNNING_PUBLISH_MS, () => {
            this._publishSourceId = 0;
            this._publishRunningPaths();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * What the popup says is happening. With one macro that is just the chain of
     * steps; with several the name has to come first, or two breadcrumbs on one
     * line are unreadable.
     */
    private _breadcrumb(): string {
        const named = this._runningPaths.size > 1;
        return [...this._runningPaths]
            .map(([macroId, path]) => {
                const trail = path.map(entry => entry.label).join(' › ');
                const name = this._store?.getMacro(macroId)?.name;
                return named && name ? `${name}: ${trail}` : trail;
            })
            .join('\n');
    }

    /** Where every run is, as `src/live.ts` describes it. */
    private _runningJson(edited: string[] = []): string {
        return JSON.stringify({
            running: [...this._runningPaths].map(([macro, path]) => ({
                macro,
                steps: path.map(entry => entry.id),
            })),
            edited,
        });
    }

    private _publishRunningPaths(): void {
        // Named once, on the first publish after the edit, so the editor can
        // say why the highlight went out. See `_stopEditedRuns`.
        this._live?.emit_signal('RunningSteps',
            new GLib.Variant('(s)', [this._runningJson([...this._stoppedByEdit])]));
        this._stoppedByEdit.clear();
    }

    // --- actions -----------------------------------------------------------

    /** The runner for this macro, built the first time the macro is run. */
    private _runnerFor(macroId: string): MacroRunner | null {
        const existing = this._runners.get(macroId);
        if (existing) {
            return existing;
        }
        if (!this._daemon || !this._evaluator || !this._settings || !this._store) {
            return null;
        }
        // A runner still unwinding after a disable — or after a quick disable
        // and enable, which leaves a fresh extension state under the same
        // macro id — is no longer the one in the map, and is not listened to.
        const current = () => this._runners.get(macroId) === runner;
        const runner: MacroRunner = new MacroRunner(
            this._daemon, this._evaluator, {
                onStatus: text => current() && this._onStatus(text),
                onRunningChanged: () => current() && this._onRunningChanged(),
                onStepsChanged: path => current() && this._onStepsChanged(macroId, path),
                shouldPause: () => this._isPointerOverMenu(),
                onFinished: (reason, error) => current() && this._onFinished(macroId, reason, error),
                onMacroControl: (action, target, at) => current()
                    ? this._macroControl(action, target, at ?? '') : 'the extension was turned off',
                macroName: id => this._store?.getMacro(id)?.name,
                waitForInput: (source, edge) => this._triggers?.waitFor(source, edge),
            }, this._turn);
        this._runners.set(macroId, runner);
        return runner;
    }

    private _onFinished(macroId: string, reason: FinishReason, error?: Error): void {
        const macro = this._store?.getMacro(macroId);
        if (reason === 'done' && macro) {
            // Ran to the end, so there is nothing left to continue from. Only
            // our own mark: a selection in another macro is where someone is
            // working, and finishing over here must not move it.
            if (resolveRunStart(macro.body, this._settings?.get_string('record-into') ?? '')) {
                this._select(macroId, `end:${macroId}`);
            }
        } else if (reason === 'error') {
            // Select the step that threw: you fix it, then press the shortcut
            // again rather than replaying everything before it.
            const failed = this._runners.get(macroId)?.failedStepId;
            if (failed) {
                this._select(macroId, `after:${failed}`);
            }
        }
        // 'stopped' leaves the key alone — pause has just written the step to
        // it, and Stop has just cleared it.

        // A start step asked for a macro that was already running: it had to end
        // before it could begin again, and it has just ended. `_running` is
        // already false by the time we are called, so this starts cleanly.
        const restartAt = this._restarting.get(macroId);
        if (this._restarting.delete(macroId) && macro) {
            void this._runners.get(macroId)?.run(macro, restartAt ?? '');
        }

        // The runner has already filed the problem; this is only the
        // interruption, for the case where the menu is closed.
        if (reason === 'error' && error) {
            Main.notify('Macroclickwerk', `“${macro?.name ?? 'Macro'}” failed: ${error.message}`);
        }
        this._popup?.refresh();
    }

    /**
     * Stop these macros' runs, and no one else's. The daemon's stop is global
     * — it aborts whatever is being played and lets go of every key — so it is
     * asked for only by the last of these, and only when they are all that is
     * playing; otherwise each run stops itself and lets go of its own keys.
     * With nothing playing at all it is still sent, as it always was: a stop
     * pressed on an idle macro is the way to free a key a crash left down.
     */
    private _stopRuns(ids: string[]): void {
        const running = this._runningMacros();
        if (running.length === 0) {
            for (const id of ids) {
                this._runners.get(id)?.stop();
            }
            return;
        }
        const stopping = running.filter(([id]) => ids.includes(id));
        const everything = stopping.length === running.length;
        stopping.forEach(([, runner], index) =>
            runner.stop(everything && index === stopping.length - 1));
    }

    /** Every macro with a runner going right now, as [id, runner]. */
    private _runningMacros(): [string, MacroRunner][] {
        return [...this._runners].filter(([, runner]) => runner.running);
    }

    /** Runners for macros that have since been deleted, gone with them. */
    /**
     * A run is a walk through the very step objects it started with, so an edit
     * made in the settings window cannot reach it: the runner is holding the old
     * document and would keep going by it to the end, which is why changing a
     * step appeared to do nothing until the macro was restarted. Stopping is the
     * honest answer, and it is the safe one — it also releases whatever the run
     * was holding down, which is the part that matters when the edit lands
     * between the two halves of a press. Press play to run the new version.
     */
    private _stopEditedRuns(changed: Set<string>): void {
        const edited = this._runningMacros().map(([id]) => id).filter(id => changed.has(id));
        if (edited.length === 0) {
            return;
        }
        // In one go, so that when they are everything that is playing, the
        // last of them can still ask the daemon to let go of the lot.
        this._stopRuns(edited);
        for (const id of edited) {
            this._stoppedByEdit.add(id);
            this._onStatus(`Stopped “${this._store?.getMacro(id)?.name ?? 'macro'}” — it changed while running`);
        }
        // Ahead of the run unwinding: the toast belongs next to the edit that
        // caused it, not a moment later.
        this._publishRunningPaths();
    }


    /** A collection switched off takes its macros out of running — those going now too. */
    private _stopSwitchedOffRuns(): void {
        const doc = this._store?.document;
        const off = this._runningMacros().map(([id]) => this._store?.getMacro(id))
            .filter((macro): macro is Macro => Boolean(macro && doc && !macroLive(doc, macro)));
        if (off.length === 0) {
            return;
        }
        this._stopRuns(off.map(macro => macro.id));
        for (const macro of off) {
            this._onStatus(`Stopped “${macro.name}” — its collection was switched off`);
        }
        this._publishRunningPaths();
    }

    private _forgetDeletedRunners(): void {
        for (const [id, runner] of [...this._runners]) {
            if (!runner.running && !this._store?.getMacro(id)) {
                this._runners.delete(id);
            }
        }
    }

    /**
     * The one toggle behind both the shortcut and the popup switch: start every
     * enabled macro, or pause them. They run together, taking turns — see `Turn`.
     *
     * Pausing is not a suspend — the runs end — but with a single macro it
     * writes down the step it was on, so pressing the shortcut again picks up
     * there instead of at the top. Stop is the separate action that throws that
     * place away.
     */
    private _runEnabled(): void {
        const macros = this._store?.enabledMacros ?? [];
        if (macros.length === 0) {
            Main.notify('Macroclickwerk', this._store?.macros.length
                ? 'No macro is switched on. Turn one on in Settings.'
                : 'No macros yet. Add one in Settings.');
            this._popup?.refresh();
            return;
        }
        if (this._runningMacros().length > 0) {
            this._pauseAll();
            return;
        }
        this._indicator?.menu.close(true);
        // We just closed it, so the pause check must not still think otherwise.
        this._menuOpen = false;
        for (const macro of macros) {
            this._runMacro(macro);
        }
    }

    /**
     * Start every macro that is switched on and not already going — each from
     * the editor's selection if that is in it, from the top if not. Unlike
     * `_runEnabled`, never a pause: a second press starts whatever has
     * finished since, and leaves what is running alone.
     */
    private _startEnabled(): object {
        const macros = this._store?.enabledMacros ?? [];
        if (macros.length === 0) {
            return {
                ok: false,
                message: this._store?.macros.length ? 'No macro is switched on' : 'No macros yet',
            };
        }
        const started = macros.filter(macro => this._runMacro(macro));
        this._popup?.refresh();
        return {
            ok: true,
            message: started.length > 0 ? `Running ${started.map(macro => `“${macro.name}”`).join(', ')}`
                : 'Everything switched on is already running',
        };
    }

    /**
     * A `start` or `stop` step reaching into another macro. Returns a reason
     * when it could not, which the runner turns into a failed step.
     *
     * Start means start: a macro already going is ended and begun again — at
     * `at` when the step names one, from the top otherwise — because there is
     * one run per macro and asking for it while it runs can only mean over
     * again. That includes a macro restarting itself, which is how a watcher
     * gets back to its first check, and with `at` how a run jumps to a step.
     */
    private _macroControl(action: 'start' | 'stop', macroId: string, at = ''): string | null {
        const macro = this._store?.getMacro(macroId);
        if (!macro) {
            return 'that macro is no longer there';
        }
        if (action === 'start' && !macroLive(this._store!.document, macro)) {
            return `“${macro.name}” is in “${collectionName(macro.collection!)}”, which is switched off`;
        }
        const runner = this._runnerFor(macroId);
        if (!runner) {
            return 'the extension is not ready yet';
        }
        if (runner.running) {
            // Only the last one going tells the daemon to let go: that request
            // is global, and would cut into whatever else is playing.
            const alone = this._runningMacros().length === 1;
            if (action === 'start') {
                this._restarting.set(macroId, at);
            } else {
                this._restarting.delete(macroId);
            }
            runner.stop(alone);
        } else if (action === 'start') {
            void runner.run(macro, at);
        }
        this._popup?.refresh();
        return null;
    }

    /** Start one macro, from the selected step when the selection is in it. */
    /**
     * `at` names the step to begin at, for a caller that has one in mind —
     * the editor's "run from here". Naming it in the request beats leaving it
     * to the mark: the mark is a second settings write, and a run that depends
     * on two writes landing in order is a run that starts in the wrong place
     * when they do not.
     */
    private _runMacro(macro: Macro, at?: string): boolean {
        const runner = this._runnerFor(macro.id);
        if (!runner || runner.running) {
            return false;
        }
        void runner.run(macro, at || this._resumeStepFor(macro));
        return true;
    }

    /**
     * Whether input is going to a settings window — the editor, left on screen
     * while recording. What is done there is editing, not part of the macro.
     */
    private _settingsWindowUnderPointer(): boolean {
        const [x, y] = global.get_pointer();
        // Topmost first: a window over the editor at that spot is what the
        // click went to.
        const actors = global.get_window_actors();
        for (let i = actors.length - 1; i >= 0; i--) {
            const window = actors[i].get_meta_window();
            if (!window || window.minimized || !actors[i].visible) {
                continue;
            }
            const frame = window.get_frame_rect();
            if (x >= frame.x && x < frame.x + frame.width && y >= frame.y && y < frame.y + frame.height) {
                return isSettingsWindow(window);
            }
        }
        return false;
    }

    private _settingsWindowFocused(): boolean {
        const window = global.display.get_focus_window();
        return window !== null && isSettingsWindow(window);
    }

    /** Halt everything, remembering where to continue from where that is one place. */
    private _pauseAll(): void {
        // Whatever a start step asked for, this press is more recent than it.
        this._restarting.clear();
        const running = this._runningMacros();
        if (running.length === 1) {
            // Read before stopping: the path is cleared when the run unwinds.
            const id = running[0][1].currentStepId;
            if (id) {
                this._select(running[0][0], `after:${id}`);
            }
        }
        // Several at once are in several places, and there is one mark. Rather
        // than pick one of them to be wrong about, the next press starts them
        // all from the top.
        //
        // Only the last one tells the daemon: that request is global — it aborts
        // whatever is being injected and lets go of every held key — so doing it
        // first would cut into a macro that is still running.
        running.forEach(([, runner], index) => runner.stop(index === running.length - 1));
        this._popup?.refresh();
    }

    /** Halt and forget where we were, so the next run starts at the top. */
    private _stopAll(): void {
        this._restarting.clear();
        this._clearMark();
        for (const [, runner] of this._runningMacros()) {
            runner.stop();
        }
        this._popup?.refresh();
    }

    /**
     * Id of the step this macro's run starts at; '' means from the beginning. It
     * is the row selected in the editor, which is also where a recording lands —
     * one mark for "here", used by both. A selection in another macro leaves this
     * one starting at the top, which is what `resolveRunStart` reports.
     */
    private _resumeStepFor(macro: Macro): string {
        return resolveRunStart(macro.body, this._settings?.get_string('record-into') ?? '');
    }

    /**
     * Move the editor's selection to a row of this macro. The two go together:
     * the row says where in a macro, and the macro is what a recording is added
     * to, so a mark pointing into one macro while another is the selected one
     * would send the next recording somewhere the editor is not showing.
     */
    private _select(macroId: string, value: string): void {
        if (!this._settings) {
            return;
        }
        if (this._store && this._store.activeMacroId !== macroId) {
            this._store.activeMacroId = macroId;
        }
        // Guarded because preferences repaints on every change of this key, and
        // most writes here are the same value it already holds.
        if (this._settings.get_string('record-into') !== value) {
            this._settings.set_string('record-into', value);
        }
    }

    /**
     * Forget where a run was left off — anywhere, or with `macro`, only a place
     * inside that macro: stopping one macro must not throw away the spot
     * another was paused at.
     */
    private _clearMark(macro?: Macro): void {
        const current = this._settings?.get_string('record-into') ?? '';
        // A body picked for recording is not somewhere a run was left off, so
        // there is nothing to forget and clearing it would move that choice.
        if (!current.startsWith('after:')) {
            return;
        }
        if (macro && !resolveRunStart(macro.body, current)) {
            return;
        }
        this._settings?.set_string('record-into', '');
    }

    /**
     * Preferences cannot grab the screen from its own process, so it bumps a
     * counter and we hand the picked rectangle back through settings.
     */
    /**
     * Watch for one click or pointer move and append it as a step. `target`
     * comes from preferences and names the list it should land in; without one
     * the step goes to the end of the selected macro.
     */
    private async _captureStep(target?: CaptureTarget): Promise<{ ok: boolean; message: string }> {
        // Every failure here is a button press that appeared to do nothing, so
        // each one is worth a line in the popup as well as the return value.
        const fail = (message: string, hint?: string) => {
            reportProblem('Recording', `could not capture a step: ${message}`, { hint });
            return { ok: false, message };
        };

        if (!this._store || !this._daemon) {
            return fail('the extension is not ready yet');
        }
        if (this._recorder?.busy) {
            return fail(this._recorder.recording ? 'stop the recording first' : 'already waiting for a click');
        }

        const macro = target?.macroId ? this._store.getMacro(target.macroId) : this._store.activeMacro;
        if (!macro) {
            return fail('no macro to add to', 'Create one in Settings → Macros first.');
        }

        const where = this._targetList(macro, target);
        if (!where) {
            return fail('could not find where to add the step',
                'The step you were adding into may have been deleted. Close and reopen Settings.');
        }

        this._indicator?.menu.close(true);
        Main.notify('Macroclickwerk', 'Click anywhere to capture it, or move the pointer and hold still.');

        let step: Step | null = null;
        try {
            step = await this._recorder!.captureOne();
        } catch (error) {
            return fail((error as Error).message,
                'Check that the macroclickwerk service is running: systemctl status macroclickwerk');
        }

        if (!step) {
            return fail('nothing was captured before it timed out',
                'Click somewhere, or move the pointer and hold it still, while it waits.');
        }

        where.list.splice(where.at, 0, step);
        this._store.save();

        const message = `Added: ${describeStep(step)}`;
        Main.notify('Macroclickwerk', message);
        return { ok: true, message };
    }

    /**
     * Click a position and report where that was — the picker overlay, the same
     * one an area is dragged out on, taking a click as the point it landed on.
     *
     * It used to wait for the daemon to report a real click and then ask the
     * stage where the pointer was. That reads a position rather than choosing
     * one, and it broke against exactly the applications this tool exists for:
     * a game holds the pointer, so the stage's answer is wherever the lock
     * froze the cursor, and the prompt saying a click was wanted was drawn
     * behind the fullscreen window that had it. The overlay takes the grab,
     * which hands the pointer back, and the coordinate is the click's own.
     */
    private async _pickPoint(): Promise<object> {
        this._indicator?.menu.close(true);
        const point = await pickRegion({
            point: true,
            hint: 'Click the position — Escape to cancel',
        });
        if (!point) {
            return { ok: false, message: 'nothing was picked' };
        }
        // The same X the Show button draws, briefly: what landed in the field,
        // said on the screen the field is about.
        showMarker(point.x, point.y, undefined, undefined, PICK_CONFIRM_MS);
        return { ok: true, x: point.x, y: point.y };
    }

    /**
     * A place on the screen and the colour it has, which for a colour check are
     * one answer rather than two: a click takes the pixel, a drag takes the
     * rectangle and the average over it — the same average the check reads when
     * it runs. With a region already given, the pick is skipped and only the
     * colour is read, which is the editor asking what that area looks like now.
     */
    /**
     * Answer one LLM check on the screen as it is, for the editor's Check now:
     * the same question a run would ask, with the model's own answer back, so
     * a prompt can be tried before a macro depends on it. The editor has just
     * minimised itself to clear the view, and is still on its way out.
     */
    private async _checkCondition(condition: LlmCondition | undefined): Promise<object> {
        if (!this._evaluator) {
            return { ok: false, message: 'the extension is not ready yet' };
        }
        if (condition?.type !== 'llm' || typeof condition.prompt !== 'string') {
            return { ok: false, message: 'only a model check can be tried this way' };
        }
        await settle(SETTLE_BEFORE_SAMPLE_MS);
        if (!this._evaluator) {
            return { ok: false, message: 'the extension was turned off' };
        }
        try {
            const verdict = await this._evaluator.askLlm(condition);
            return { ok: true, match: verdict.match, reason: verdict.reason, latencyMs: verdict.latencyMs };
        } catch (error) {
            return { ok: false, message: (error as Error).message };
        }
    }

    private async _pickColor(given: Region | null): Promise<object> {
        const region = given ?? await pickRegion({
            point: true,
            hint: 'Click a pixel for its colour, or drag over an area for its average — Escape to cancel',
        });
        if (!region) {
            return { ok: false, message: 'nothing was picked' };
        }

        await settle(SETTLE_BEFORE_SAMPLE_MS);
        clearMarker();   // an outline on screen is not the colour picked
        const pixbuf = await captureRegion(region.x, region.y, region.w, region.h);
        // The average, which is the same thing the check reads when it runs —
        // one number to store, the same number to compare against.
        const color = formatColor(averageColor(pixbuf));
        // Only now, around the very pixels that were just read.
        flashRegion(region);
        return { ok: true, region, color };
    }

    /**
     * Run one step, now, because a play button in the editor asked. Only that
     * step: preferences does not offer this on a loop or an `if`, which would
     * take their whole body with them — and an endless loop would take the
     * session, from a window that has no Stop.
     */
    private async _runOneStep(request: { macroId?: string; stepId?: string }): Promise<object> {
        if (!this._store) {
            return { ok: false, message: 'the extension is not ready yet' };
        }
        const macro = request.macroId ? this._store.getMacro(request.macroId) : this._store.activeMacro;
        const loc = macro && request.stepId ? findStep(macro.body, request.stepId) : null;
        if (!loc) {
            return { ok: false, message: 'that step is no longer in the macro' };
        }
        const runner = this._runnerFor(macro!.id);
        if (!runner) {
            return { ok: false, message: 'the extension is not ready yet' };
        }
        if (runner.running) {
            return { ok: false, message: 'this macro is running — stop it first' };
        }
        return runner.runSingle(loc.step);
    }

    /**
     * Start, pause or stop one macro, because a button beside it in the editor
     * asked. The panel switch runs everything that is switched on; this is the
     * one you are looking at, whether it is switched on or not.
     *
     * Pause and stop both end the run — neither suspends anything — and differ
     * only in what they leave behind: pause writes down the step it got to,
     * stop throws that place away. It is the same pair the panel offers, where
     * the switch pauses and the Stop item below it does not.
     */
    private _runOneMacro(request: { macroId?: string; action?: string; at?: string }): object {
        // No macro named: the editor's Start and Stop, for everything.
        if (!request.macroId) {
            if (request.action === 'stop') {
                this._stopAll();
                return { ok: true, message: 'Stopped' };
            }
            return this._startEnabled();
        }
        const macro = this._store?.getMacro(request.macroId);
        if (!macro) {
            return { ok: false, message: 'that macro is no longer there' };
        }
        if (request.action !== 'stop' && request.action !== 'pause' && !macroLive(this._store!.document, macro)) {
            const message = `“${macro.name}” is in “${collectionName(macro.collection!)}”, which is switched off`;
            Main.notify('Macroclickwerk', message);
            return { ok: false, message };
        }
        if (request.action === 'stop' || request.action === 'pause') {
            const runner = this._runners.get(macro.id);
            const paused = request.action === 'pause';
            // A start step may have asked for this macro to begin again once
            // it ends. This press is more recent than that, and says otherwise.
            this._restarting.delete(macro.id);
            if (paused) {
                // Read before stopping: the path is cleared as the run unwinds.
                // Writing it is the whole difference between the two buttons —
                // ▶ starts at the editor's selection, so leaving the mark here
                // is what makes the next press continue rather than restart.
                const id = runner?.currentStepId;
                if (id) {
                    this._select(macro.id, `after:${id}`);
                }
            } else {
                this._clearMark(macro);
            }
            if (runner) {
                this._stopRuns([macro.id]);
            } else {
                // Nothing is running under that id, so whatever the published
                // state says about it is out of date. Say so here, because the
                // run loop that would normally publish it is not there to: an
                // editor left showing Pause for a run that does not exist has
                // no way back, every press being answered by a stop that stops
                // nothing and republishes nothing.
                this._runningPaths.delete(macro.id);
                this._publishRunningPaths();
            }
            this._popup?.refresh();
            return {
                ok: true,
                message: paused ? `Paused “${macro.name}”` : `Stopped “${macro.name}”`,
            };
        }
        if (!this._runMacro(macro, request.at)) {
            return { ok: false, message: 'it is already running' };
        }
        return { ok: true, message: `Running “${macro.name}”` };
    }

    /** Where a recording lands: whichever row the editor has selected. */
    private _recordTarget(macro: Macro): RecordTarget {
        return resolveRecordTarget(macro.body, this._settings?.get_string('record-into') ?? '');
    }

    private _targetList(macro: Macro, target?: CaptureTarget): { list: Step[]; at: number } | null {
        if (!target) {
            // Nobody named a list, so the editor's choice stands. A request from
            // preferences always names one, even when that one is the top.
            return this._recordTarget(macro);
        }
        if (!target.parentStepId) {
            return { list: macro.body, at: macro.body.length };
        }
        const loc = findStep(macro.body, target.parentStepId);
        if (!loc) {
            return null;
        }
        const lists = childLists(loc.step);
        const match = lists.find(list => list.key === target.listKey) ?? lists[0];
        return match ? { list: match.steps, at: match.steps.length } : null;
    }

    /**
     * Answer one of preferences' requests. Each arrives as serialled JSON on a
     * `<name>-request` key; whatever the handler returns goes back on
     * `<name>-result` carrying the same serial, which is also what makes the
     * value differ every time — GSettings does not signal an identical write.
     */
    private async _answerRequest<T extends { serial?: number }>(
        name: string,
        handle: (request: T) => Promise<object | void> | object | void,
    ): Promise<void> {
        const raw = this._settings?.get_string(`${name}-request`) ?? '';
        if (!raw) {
            return;
        }

        let request: T;
        try {
            request = JSON.parse(raw) as T;
        } catch (error) {
            reportProblem('Settings', `a ${name} request from preferences was malformed`, {
                hint: 'The button that sent it will do nothing until preferences is reopened.',
                error: error as Error,
            });
            return;
        }

        let answer: object | void;
        try {
            answer = await handle(request);
        } catch (error) {
            // Preferences is waiting on the reply, so this cannot just throw into
            // the void: without an answer the button there stays stuck.
            reportProblem('Settings', `the ${name} request failed: ${(error as Error).message}`, {
                hint: 'Preferences asked the shell to do something and it did not work. ' +
                    'Try it again from the preferences window.',
                error: error as Error,
            });
            // Shaped like a handler's own failure answer, so the caller in
            // preferences shows the reason instead of "unknown reason".
            answer = { ok: false, message: (error as Error).message };
        }

        if (answer !== undefined) {
            this._settings?.set_string(
                `${name}-result`,
                JSON.stringify({ serial: request.serial ?? 0, ...answer }),
            );
        }
    }

    /**
     * Start or stop the recording, and say which happened: `recording` is the
     * state afterwards, `problem` the reason when a start went nowhere. The
     * shortcut ignores the answer; the request from preferences relays it.
     */
    private async _toggleRecording(): Promise<{ recording: boolean; problem?: string }> {
        if (!this._recorder || !this._store) {
            return { recording: false, problem: 'the extension is not ready yet' };
        }
        const macro = this._store.activeMacro;
        if (!macro) {
            Main.notify('Macroclickwerk', 'Create a macro before recording.');
            return { recording: false, problem: 'create a macro before recording' };
        }

        if (this._recorder.recording) {
            const steps = await this._recorder.stop();
            const target = this._recordTarget(macro);
            // Appending after an endless loop would put them somewhere that never
            // runs, which is otherwise invisible until you wonder why nothing
            // happens. Inside a body there is no such trap: that is where the
            // loop goes round.
            const atEnd = target.list === macro.body && target.at === macro.body.length;
            const stranded = steps.length > 0 && atEnd && !reachesEnd(macro.body);
            target.list.splice(target.at, 0, ...steps);
            this._store.save();
            this._updateIcon();
            this._popup?.refresh();
            if (stranded) {
                const warning = `Recorded ${steps.length} step${steps.length === 1 ? '' : 's'}, but ` +
                    `“${macro.name}” never gets past its endless loop. Move them inside it in Settings.`;
                this._popup?.setDetail(warning);
                reportProblem('Recording', `${steps.length} recorded step${steps.length === 1 ? '' : 's'} will never run`, {
                    where: macro.name,
                    hint: 'They landed after an endless loop. Open Settings → Macros and drag them ' +
                        'into the loop body.',
                });
                Main.notify('Macroclickwerk', warning);
            }
            return { recording: false };
        }

        for (const [, runner] of this._runningMacros()) {
            runner.stop();
        }

        // An open shell menu holds the keyboard grab, which would stop you from
        // driving the app you are recording against.
        this._indicator?.menu.close(true);

        try {
            this._updateIgnoredRecordingKeys();
            await this._recorder.start(lastPointerEndpoint(macro.body));
        } catch (error) {
            reportProblem('Recording', `could not start: ${(error as Error).message}`, {
                hint: 'The daemon has to be running and capturing your devices. ' +
                    'Check it with: systemctl status macroclickwerk',
                error: error as Error,
            });
            Main.notify('Macroclickwerk', `Could not start recording: ${(error as Error).message}`);
            this._updateIcon();
            return { recording: false, problem: (error as Error).message };
        }
        const where = this._recordTarget(macro).where;
        Main.notify('Macroclickwerk', `Recording into “${macro.name}”${where ? `, ${where}` : ''}. ` +
            'Press the shortcut again to stop.');
        this._updateIcon();
        return { recording: true };
    }

    private _onShortcut(name: string): void {
        switch (name) {
            case 'run-macro':
                this._runEnabled();
                break;
            case 'record-toggle':
                void this._toggleRecording();
                break;
            case 'capture-step':
                void this._captureStep();
                break;
            case 'panic-stop':
                this._recorder?.cancel();
                // A full stop, not a pause: the emergency key should leave
                // nothing armed to carry on from.
                this._stopAll();
                if (this._recorder?.recording) {
                    void this._recorder.stop();
                }
                this._updateIcon();
                break;
        }
    }

    // --- configuration -----------------------------------------------------

    private _onSettingChanged(key: string): void {
        if (key === 'macros' || key === 'active-macro-id') {
            this._popup?.refresh();
            return;
        }
        if (key === 'record-into') {
            // The selected row is also where the next run starts, and the popup
            // says so — "Continue" rather than "Run".
            this._popup?.refresh();
            return;
        }
        if (key === 'triggers') {
            this._triggers?.setTriggers(parseTriggers(this._settings?.get_string('triggers') ?? '[]'));
            return;
        }
        if (key === 'expanded-rows') {
            return; // the editor's own layout memory; nothing runs off it
        }
        if (key === 'recording') {
            return; // our own state; nothing to redo here
        }
        if (key === 'pick-region-request') {
            void this._answerRequest('pick-region', async () => {
                const region = await pickRegion();
                // Flashed back at you: the picker is gone by the time the
                // editor shows the numbers, and this says which rectangle they
                // are before you have to trust them.
                if (region) {
                    flashRegion(region);
                }
                return { region };
            });
            return;
        }
        if (key === 'pick-color-request') {
            void this._answerRequest<{ serial?: number; region?: Region | null }>(
                'pick-color', request => this._pickColor(request.region ?? null));
            return;
        }
        if (key === 'pick-point-request') {
            void this._answerRequest('pick-point', () => this._pickPoint());
            return;
        }
        if (key === 'capture-step-request') {
            void this._answerRequest<CaptureTarget>('capture-step', target => this._captureStep(target));
            return;
        }
        if (key === 'record-request') {
            void this._answerRequest('record', async () => {
                const outcome = await this._toggleRecording();
                return outcome.problem
                    ? { ok: false, message: outcome.problem }
                    : { ok: true, recording: outcome.recording };
            });
            return;
        }
        if (key === 'check-condition-request') {
            void this._answerRequest<{ serial?: number; condition?: LlmCondition }>(
                'check-condition', request => this._checkCondition(request.condition));
            return;
        }
        if (key === 'run-step-request') {
            void this._answerRequest<{ serial?: number; macroId?: string; stepId?: string }>(
                'run-step', request => this._runOneStep(request));
            return;
        }
        if (key === 'run-macro-request') {
            void this._answerRequest<{ serial?: number; macroId?: string; action?: string; at?: string }>(
                'run-macro', request => this._runOneMacro(request));
            return;
        }
        if (key === 'show-marker-request') {
            // Purely visual: returning nothing means no answer is written back.
            void this._answerRequest<{ serial?: number; x: number; y: number; w?: number; h?: number }>(
                'show-marker',
                ({ x, y, w, h }) => {
                    if (Number.isFinite(x) && Number.isFinite(y)) {
                        showMarker(x, y, w, h);
                    }
                },
            );
            return;
        }
        if (key === 'record-toggle') {
            this._updateIgnoredRecordingKeys();
            return;
        }
        if (key.startsWith('saved-') || key.endsWith('-result')) {
            return;
        }

        const config: Config | undefined = this._store?.config;
        if (!config) {
            return;
        }
        this._daemon?.setPaths(config.controlSocket, config.eventSocket);
        this._evaluator?.setConfig(config);
        this._recorder?.setConfig(config);
    }

    /** Keep the stop-recording chord out of the recording itself. */
    private _updateIgnoredRecordingKeys(): void {
        const accelerators = this._settings?.get_strv('record-toggle') ?? [];
        const codes = accelerators.flatMap(acceleratorToEvdevCodes);
        this._recorder?.setIgnoredCodes(codes);
    }

    private async _checkDaemon(): Promise<void> {
        if (!this._daemon) {
            return;
        }
        let complaint = '';
        let hint = '';
        try {
            const status = await this._daemon.status();
            if (status.version < 2) {
                complaint = `it speaks protocol v${status.version}, this extension needs v2`;
                hint = 'Rebuild and reinstall it: cd macroclickwerk && ./deploy.sh';
            } else if (status.devices.length === 0) {
                complaint = 'it captured no input devices';
                hint = 'Nothing can be recorded or replayed. The device names in ' +
                    '/etc/systemd/system/macroclickwerk.service must match this machine — list them with ' +
                    "grep '^N: Name' /proc/bus/input/devices";
            }
        } catch (error) {
            complaint = `cannot reach it at ${this._daemon.controlPath}: ${(error as Error).message}`;
            hint = 'Nothing can be recorded or replayed until it answers. ' +
                'Check it with: systemctl status macroclickwerk';
        }
        // Checked on every menu open, so only a *change* is news. Repeating an
        // unchanged complaint would undo Clear the moment the menu reopened —
        // with the daemon deliberately stopped, Clear could never stick.
        if (complaint && complaint !== this._lastDaemonComplaint) {
            reportProblem('Daemon', complaint, { hint });
        }
        this._lastDaemonComplaint = complaint;
    }
}
