/**
 * One cast device over castv2-client: a connection that is kept open and reconnected, the
 * receiver status (volume, running app) as events, the media session of the running app joined
 * for its status (player state, what plays), and the commands. The client class is injectable,
 * so the logic runs against a fake in the tests.
 */

import {EventEmitter} from 'node:events';
import {hasMedia, isIdleApp, runningApp} from './items.js';

/**
 * How long a request may stay unanswered. castv2-client's own heartbeat calls a device gone after
 * three unanswered pings of 5 s (lib/controllers/heartbeat.js); a request gets the same 15 s.
 */
export const ANSWER_MS = 15_000;

export class CastDevice extends EventEmitter {
    /**
     * @param {object} a
     * @param {string} a.host
     * @param {number} [a.port]
     * @param {string} a.label for log lines
     * @param {object} a.log
     * @param {() => object} a.createClient castv2-client's Client, or a fake
     * @param {object} a.receiver castv2-client's DefaultMediaReceiver (the media app to join)
     * @param {number} [a.reconnectMs]
     * @param {number} [a.positionMs] poll the media status this often while playing (0 = never)
     * @param {number} [a.answerMs] how long a request to the device may stay unanswered
     */
    constructor({
        host,
        port = 8009,
        label,
        log,
        createClient,
        receiver,
        reconnectMs = 10_000,
        positionMs = 0,
        answerMs = ANSWER_MS,
    }) {
        super();
        this.host = host;
        this.port = port;
        this.label = label;
        this.log = log;
        this.createClient = createClient;
        this.receiver = receiver;
        this.reconnectMs = reconnectMs;
        this.positionMs = positionMs;
        this.answerMs = answerMs;
        this.client = null;
        this.player = null;
        this.app = null;
        // the app that runs now, with or without media: null on the idle screen, undefined while the
        // device has not said (not connected, or connected and the receiver status not in yet)
        this.running = undefined;
        this.connected = false;
        this.stopped = false;
        this.timer = null;
        this.positionTimer = null;
        this.positionFailed = false;
        this.failures = 0;
        this.pending = new Set(); // requests the device has not answered yet
    }

    /**
     * A request to the device as a promise that always settles. castv2-client answers a request
     * only when the matching message arrives (lib/controllers/request-response.js), so one the
     * device never answers would wait for ever: it ends after `answerMs`, or when the connection
     * goes (`disconnect`).
     * @param {string} what for the error: "the volume command", "the status request", ...
     * @param {(cb: (err: Error | null, result?: any) => void) => void} fn
     */
    request(what, fn) {
        return new Promise((resolve, reject) => {
            const entry = {what, reject: null};
            const settle = (done, value) => {
                if (!this.pending.delete(entry)) {
                    return;
                }
                clearTimeout(timer);
                done(value);
            };
            entry.reject = (err) => settle(reject, err);
            const timer = setTimeout(
                () =>
                    entry.reject(new Error(`no answer from ${this.label} to ${what} within ${this.answerMs / 1000} s`)),
                this.answerMs,
            );
            this.pending.add(entry);
            try {
                fn((err, result) => (err ? entry.reject(err) : settle(resolve, result)));
            } catch (err) {
                entry.reject(err);
            }
        });
    }

    /** Where the device is now (mdns saw it move): reconnect there. */
    move(host, port = 8009) {
        if (host === this.host && port === this.port) {
            return;
        }
        this.host = host;
        this.port = port;
        this.disconnect();
        this.connect();
    }

    connect() {
        if (this.stopped || this.client) {
            return;
        }
        const client = this.createClient();
        this.client = client;
        this.log.debug(`${this.label} < connecting ${this.host}:${this.port}`);
        client.on('error', (err) => {
            if (this.client === client) {
                this.failed(err.message);
            }
        });
        // castv2-client's Client emits only 'error' and 'status'. A connection the device ends
        // without an error (a reboot, an update) shows as 'close' on the castv2 connection it
        // wraps (castv2/lib/client.js), and nowhere else: its heartbeat stops with the socket.
        client.client.on('close', () => {
            if (this.client === client) {
                this.lost();
            }
        });
        client.on('status', (status) => {
            if (this.client === client) {
                this.onReceiverStatus(status);
            }
        });
        try {
            client.connect({host: this.host, port: this.port}, () => {
                if (this.client !== client) {
                    return;
                }
                this.connected = true;
                this.log.info(`${this.label} connected (${this.host})`);
                this.emit('online');
                // A device that does not give its status is not a working connection: the volume
                // and the app would stay unknown while it shows as online.
                this.request('the status request', (cb) => client.getStatus(cb)).then(
                    (status) => {
                        if (this.client === client) {
                            this.failures = 0;
                            this.onReceiverStatus(status);
                        }
                    },
                    (err) => {
                        if (this.client === client) {
                            this.failed(`no receiver status after connecting: ${err.message}`);
                        }
                    },
                );
            });
        } catch (err) {
            this.log.warn(`${this.label}: ${err.message}`);
            this.lost();
        }
    }

    /** This connection does not work: say why (once per streak of failures), drop it, try again later. */
    failed(why) {
        if (this.failures === 0) {
            this.log.warn(`${this.label}: ${why}`);
        }
        this.failures++;
        this.lost();
    }

    /** The connection is gone: tell, clean up, try again later. */
    lost() {
        const was = this.connected;
        this.disconnect();
        if (was) {
            this.log.info(`${this.label} disconnected`);
        }
        if (this.stopped) {
            return;
        }
        if (was) {
            this.emit('offline');
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.connect();
        }, this.reconnectMs);
        this.timer.unref?.();
    }

    disconnect() {
        clearTimeout(this.timer);
        this.timer = null;
        this.stopPosition();
        this.player = null;
        this.app = null;
        this.running = undefined;
        const client = this.client;
        this.client = null;
        this.connected = false;
        for (const entry of [...this.pending]) {
            entry.reject(new Error(`${this.label}: the connection went away before ${entry.what} was answered`));
        }
        if (client) {
            try {
                client.close();
            } catch (err) {
                // a connection that is closed already has no socket left to destroy (a TypeError in castv2)
                this.log.debug(`${this.label}: closing: ${err.message}`);
            }
        }
    }

    stop() {
        this.stopped = true;
        this.disconnect();
    }

    onReceiverStatus(status) {
        this.emit('receiver', status);
        const app = runningApp(status);
        this.running = isIdleApp(app) ? null : app;
        if (isIdleApp(app) || !hasMedia(app)) {
            if (this.player) {
                this.player = null;
                this.stopPosition();
            }
            this.app = null;
            this.emit('media', null);
            return;
        }
        if (this.app && this.app.sessionId === app.sessionId && this.player) {
            return;
        }
        this.app = app;
        this.player = null;
        const client = this.client;
        client.join(app, this.receiver, (err, player) => {
            if (err || !player || this.client !== client || this.app !== app) {
                if (err) {
                    this.log.debug(`${this.label}: cannot join ${app.displayName}: ${err.message}`);
                }
                return;
            }
            this.player = player;
            player.on('status', (media) => {
                if (this.player === player) {
                    this.onMediaStatus(media);
                }
            });
            this.request('the media status request', (cb) => player.getStatus(cb)).then(
                (media) => {
                    if (this.player === player) {
                        this.onMediaStatus(media);
                    }
                },
                (e) => {
                    if (this.player === player) {
                        // the session stays joined: what plays shows with the app's next own report
                        this.log.warn(`${this.label}: ${app.displayName} did not give what plays: ${e.message}`);
                    }
                },
            );
        });
    }

    onMediaStatus(media) {
        this.emit('media', media || null);
        if (media && media.playerState === 'PLAYING') {
            this.startPosition();
        } else {
            this.stopPosition();
        }
    }

    startPosition() {
        if (this.positionTimer || !(this.positionMs > 0)) {
            return;
        }
        this.positionTimer = setInterval(() => {
            const player = this.player;
            if (!player) {
                this.stopPosition();
                return;
            }
            this.request('the position request', (cb) => player.getStatus(cb)).then(
                (media) => {
                    if (this.player === player) {
                        this.positionFailed = false;
                        this.emit('media', media || null);
                    }
                },
                (err) => {
                    // once per streak: the position stays where it was until a poll works again
                    if (this.player === player && !this.positionFailed) {
                        this.positionFailed = true;
                        this.log.warn(`${this.label}: the position is not updated: ${err.message}`);
                    }
                },
            );
        }, this.positionMs);
        this.positionTimer.unref?.();
    }

    stopPosition() {
        this.positionFailed = false;
        if (this.positionTimer) {
            clearInterval(this.positionTimer);
            this.positionTimer = null;
        }
    }

    requireClient() {
        if (!this.client || !this.connected) {
            throw new Error(`${this.label} is not connected`);
        }
        return this.client;
    }

    requirePlayer() {
        if (!this.player) {
            throw new Error(`${this.label}: nothing is playing that can be controlled`);
        }
        return this.player;
    }

    async setVolume(level) {
        const client = this.requireClient();
        return this.request('the volume command', (cb) => client.setVolume({level}, cb));
    }

    async setMuted(muted) {
        const client = this.requireClient();
        return this.request('the mute command', (cb) => client.setVolume({muted}, cb));
    }

    async play() {
        const player = this.requirePlayer();
        return this.request('the play command', (cb) => player.play(cb));
    }

    async pause() {
        const player = this.requirePlayer();
        return this.request('the pause command', (cb) => player.pause(cb));
    }

    /**
     * Stop what plays. With nothing playing there is nothing to stop, and that is not a failure:
     * the idle screen, or a joined app whose media session is idle or absent. The device is asked
     * for that, not this object's last report; castv2-client's own `stop()` throws without a
     * session. An app that runs with no media session joined here still fails: whether it plays
     * is not known.
     * @returns {Promise<boolean>} true when something was stopped, false when nothing was playing
     */
    async stopMedia() {
        this.requireClient();
        if (this.running === null) {
            return false;
        }
        const player = this.requirePlayer();
        const media = await this.request('the media status request', (cb) => player.getStatus(cb));
        if (!media || !media.playerState || media.playerState === 'IDLE') {
            return false;
        }
        await this.request('the stop command', (cb) => player.stop(cb));
        return true;
    }

    async seek(seconds) {
        const player = this.requirePlayer();
        return this.request('the seek command', (cb) => player.seek(seconds, cb));
    }

    /** Launch the default media receiver and load media into it. */
    async load(media, {autoplay = true} = {}) {
        const client = this.requireClient();
        const player = await this.request('the launch of the media receiver', (cb) => client.launch(this.receiver, cb));
        if (this.client !== client) {
            throw new Error(`${this.label} went away while launching`);
        }
        this.player = player;
        player.on('status', (status) => {
            if (this.player === player) {
                this.onMediaStatus(status);
            }
        });
        const status = await this.request('the load command', (cb) => player.load(media, {autoplay}, cb));
        this.onMediaStatus(status);
        return status;
    }

    /**
     * Close the running app (back to the idle screen). The receiver is asked to stop the session;
     * castv2-client's own `client.stop()` wants an application it has joined, and an app without
     * media is never joined here.
     */
    async quit() {
        const client = this.requireClient();
        const app = this.running;
        if (!app) {
            throw new Error(`${this.label}: no app is running`);
        }
        await this.request('the quit command', (cb) => client.receiver.stop(app.sessionId, cb));
    }
}
