import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {CastDevice} from '../lib/cast.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};
const MEDIA_NS = {name: 'urn:x-cast:com.google.cast.media'};
const Receiver = {};

/**
 * castv2-client's Client as far as CastDevice uses it, and no kinder than the library (1.2.0):
 * it emits only 'error' and 'status'; the end of the connection is a 'close' on the castv2
 * connection it wraps (`client.client`); closing twice throws; a request is answered only when
 * the device answers (`world.silent` names the requests it does not answer); `stop()` wants an
 * application it can close; play, pause, stop and seek read the id of the media session the last
 * status gave, and throw when there is none (lib/controllers/media.js, `sessionRequest`).
 */
class FakeClient extends EventEmitter {
    constructor(world) {
        super();
        this.world = world;
        world.clients.push(this);
        this.calls = world.calls;
        this.client = new EventEmitter(); // the castv2 connection
        this.closed = false;
        this.receiver = {
            stop: (sessionId, cb) => {
                this.calls.push(`receiver.stop ${sessionId}`);
                if (!this.world.silent.includes('quit')) {
                    cb(null, []);
                }
            },
        };
    }
    connect(opts, cb) {
        this.calls.push(`connect ${opts.host}:${opts.port}`);
        if (this.world.refuse) {
            setImmediate(() => this.emit('error', new Error('ECONNREFUSED')));
            return;
        }
        setImmediate(cb);
    }
    getStatus(cb) {
        this.calls.push('getStatus');
        if (this.world.silent.includes('status')) {
            return;
        }
        if (this.world.statusError) {
            cb(new Error(this.world.statusError));
            return;
        }
        cb(null, this.world.receiverStatus);
    }
    setVolume(v, cb) {
        this.calls.push(`setVolume ${JSON.stringify(v)}`);
        if (!this.world.silent.includes('volume')) {
            cb(null, v);
        }
    }
    join(app, receiver, cb) {
        this.calls.push(`join ${app.displayName}`);
        const player = new FakePlayer(this.world);
        this.world.player = player;
        setImmediate(() => cb(null, player));
    }
    launch(receiver, cb) {
        this.calls.push('launch');
        const player = new FakePlayer(this.world);
        this.world.player = player;
        setImmediate(() => cb(null, player));
    }
    stop(application, cb) {
        application.close();
        this.receiver.stop(application.session.sessionId, cb);
    }
    close() {
        if (this.closed) {
            throw new TypeError("Cannot read properties of null (reading 'destroy')");
        }
        this.closed = true;
        this.calls.push('close');
        setImmediate(() => this.client.emit('close'));
    }
    /** The device ends the connection without an error (a reboot, an update). */
    endedByDevice() {
        this.closed = true;
        this.client.emit('close');
    }
}

class FakePlayer extends EventEmitter {
    constructor(world) {
        super();
        this.world = world;
        this.calls = world.calls;
    }
    getStatus(cb) {
        this.calls.push('player.getStatus');
        if (this.world.mediaError === 'throw') {
            throw new TypeError("Cannot read properties of null (reading 'send')");
        }
        if (this.world.mediaError) {
            cb(new Error(this.world.mediaError));
            return;
        }
        this.currentSession = this.world.mediaStatus;
        cb(null, this.world.mediaStatus);
    }
    session() {
        if (!this.currentSession) {
            throw new TypeError("Cannot read properties of undefined (reading 'mediaSessionId')");
        }
    }
    play(cb) {
        this.session();
        this.calls.push('player.play');
        cb(null);
    }
    pause(cb) {
        this.session();
        this.calls.push('player.pause');
        cb(null);
    }
    stop(cb) {
        this.session();
        this.calls.push('player.stop');
        cb(null);
    }
    seek(s, cb) {
        this.session();
        this.calls.push(`player.seek ${s}`);
        cb(null);
    }
    load(media, opts, cb) {
        this.calls.push(`player.load ${media.contentId} autoplay=${opts.autoplay}`);
        cb(null, {playerState: 'BUFFERING', media});
    }
}

const spotify = {appId: 'CC32E753', displayName: 'Spotify', sessionId: 's1', namespaces: [MEDIA_NS]};
const backdrop = {appId: 'E8C28D3C', displayName: 'Backdrop', isIdleScreen: true, sessionId: 's0'};
// an app without the media namespace: it runs, but no media session can be joined
const netflix = {appId: 'CA5E8412', displayName: 'Netflix', sessionId: 's2', namespaces: []};

function world(overrides = {}) {
    return {
        clients: [],
        calls: [],
        refuse: false,
        silent: [],
        statusError: null,
        mediaError: null,
        receiverStatus: {applications: [backdrop], volume: {level: 0.5, muted: false}},
        mediaStatus: {playerState: 'PLAYING', currentTime: 1, media: {metadata: {title: 'Song'}}},
        player: null,
        ...overrides,
    };
}

/**
 * Lets what a test started come to rest. The fake answers one step per turn of the event loop
 * (setImmediate; its longest chain, connect and then join, is two), so after the pause the loop
 * gets turns of its own: on a machine that stalls for longer than the pause, the timer is due
 * before the fake has answered anything.
 */
const tick = async () => {
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 10; i++) {
        await new Promise((r) => setImmediate(r));
    }
};
/** Wait for something that is to happen (a busy machine makes timers late, never early). */
async function until(what, check) {
    for (let i = 0; i < 500 && !check(); i++) {
        await new Promise((r) => setTimeout(r, 2));
    }
    assert.ok(check(), what);
}

function device(w, extra = {}) {
    const events = [];
    const warnings = [];
    const d = new CastDevice({
        host: '10.0.0.1',
        label: 'tv',
        log: {...log, warn: (line) => warnings.push(line)},
        createClient: () => new FakeClient(w),
        receiver: Receiver,
        reconnectMs: 10,
        ...extra,
    });
    for (const ev of ['online', 'offline', 'receiver', 'media']) {
        d.on(ev, (payload) => events.push([ev, payload]));
    }
    return {d, events, warnings};
}

describe('cast device', () => {
    test('connects, reads the receiver status, joins a media app and reports what plays', async () => {
        const w = world();
        const {d, events} = device(w);
        d.connect();
        await tick();
        assert.equal(d.connected, true);
        assert.deepEqual(
            events.map((e) => e[0]),
            ['online', 'receiver', 'media'],
        );
        assert.equal(events[2][1], null, 'the idle screen has no media');
        // Spotify starts
        w.clients[0].emit('status', {applications: [spotify], volume: {level: 0.5, muted: false}});
        await tick();
        assert.ok(w.calls.includes('join Spotify'));
        assert.equal(events.at(-1)[0], 'media');
        assert.equal(events.at(-1)[1].media.metadata.title, 'Song');
        // a player event
        w.player.emit('status', {playerState: 'PAUSED'});
        assert.equal(events.at(-1)[1].playerState, 'PAUSED');
        // the same session again: no second join
        const joins = w.calls.filter((c) => c === 'join Spotify').length;
        w.clients[0].emit('status', {applications: [spotify], volume: {level: 0.6, muted: false}});
        await tick();
        assert.equal(w.calls.filter((c) => c === 'join Spotify').length, joins);
        // back to the idle screen
        w.clients[0].emit('status', {applications: [backdrop], volume: {level: 0.6, muted: false}});
        assert.equal(events.at(-1)[1], null);
        assert.equal(d.player, null);
        d.stop();
    });

    test('commands reach the client and the player; without a player they fail clearly', async () => {
        const w = world({receiverStatus: {applications: [spotify], volume: {level: 0.5, muted: false}}});
        const {d} = device(w);
        d.connect();
        await tick();
        await d.setVolume(0.3);
        await d.setMuted(true);
        await d.pause();
        await d.seek(42);
        await d.play();
        await d.quit();
        assert.deepEqual(w.calls.slice(-6), [
            'setVolume {"level":0.3}',
            'setVolume {"muted":true}',
            'player.pause',
            'player.seek 42',
            'player.play',
            'receiver.stop s1',
        ]);
        w.clients[0].emit('status', {applications: [backdrop], volume: {level: 0.5, muted: false}});
        await assert.rejects(d.play(), /nothing is playing/);
        const status = await d.load({contentId: 'https://h/a.mp3', contentType: 'audio/mpeg'}, {autoplay: true});
        assert.equal(status.playerState, 'BUFFERING');
        assert.ok(w.calls.includes('launch'));
        assert.ok(w.calls.includes('player.load https://h/a.mp3 autoplay=true'));
        d.stop();
        await assert.rejects(d.setVolume(1), /not connected/);
    });

    test('a lost connection comes back by itself; a refused one keeps trying quietly', async () => {
        const w = world();
        const {d, events} = device(w);
        d.connect();
        await tick();
        // the device ends the connection without an error: the client itself says nothing
        w.clients[0].endedByDevice();
        assert.equal(d.connected, false);
        assert.equal(events.at(-1)[0], 'offline');
        await until('connected again after the reconnect delay', () => d.connected);
        assert.equal(w.clients.length, 2, 'with a new client');
        assert.equal(events.filter((e) => e[0] === 'offline').length, 1, 'told once');
        d.stop();

        const refused = world({refuse: true});
        const {d: d2, events: e2} = device(refused);
        d2.connect();
        await until('keeps trying', () => refused.clients.length >= 3);
        assert.equal(e2.length, 0, 'never online, so never offline');
        d2.stop();
    });

    test('the position poll ends with the connection, and a poll that fails is said once', async () => {
        const w = world({receiverStatus: {applications: [spotify], volume: {level: 0.5, muted: false}}});
        const {d, events, warnings} = device(w, {positionMs: 5});
        d.connect();
        await tick();
        assert.ok(d.positionTimer, 'polling while it plays');
        // the device ends the connection while it plays: no poll on the closed connection
        w.clients[0].endedByDevice();
        assert.equal(d.positionTimer, null);
        const polls = w.calls.filter((c) => c === 'player.getStatus').length;
        await new Promise((r) => setTimeout(r, 8));
        assert.equal(w.calls.filter((c) => c === 'player.getStatus').length, polls);
        // back again; now the player's channel is gone under the poll (castv2 throws in send)
        await until('polling again after the reconnect', () => d.connected && d.positionTimer);
        w.mediaError = 'throw';
        await until('the failed poll is said', () => warnings.length > 0);
        const media = events.filter((e) => e[0] === 'media').length;
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(
            warnings,
            ["tv: the position is not updated: Cannot read properties of null (reading 'send')"],
            'once, not at every poll',
        );
        assert.equal(events.filter((e) => e[0] === 'media').length, media, 'no new position meanwhile');
        w.mediaError = null;
        await until('it goes on when a poll works again', () => events.filter((e) => e[0] === 'media').length > media);
        d.stop();
    });

    test('a command the device never answers ends: after the bound, or with the connection', async () => {
        const w = world({silent: ['volume']});
        const {d} = device(w, {answerMs: 20});
        d.connect();
        await tick();
        await assert.rejects(d.setVolume(0.3), /^Error: no answer from tv to the volume command within 0\.02 s$/);
        assert.equal(d.pending.size, 0);
        assert.equal(d.connected, true, 'one unanswered command is not a lost connection');
        // in flight when the connection goes
        const inFlight = d.setVolume(0.4);
        w.clients[0].endedByDevice();
        await assert.rejects(inFlight, /^Error: tv: the connection went away before the volume command was answered$/);
        // an answer that comes after all changes nothing
        d.stop();
        assert.equal(d.pending.size, 0);
    });

    test('quit stops the app that runs, with or without media, and says so when none runs', async () => {
        const w = world({receiverStatus: {applications: [netflix], volume: {level: 0.5, muted: false}}});
        const {d} = device(w);
        d.connect();
        await tick();
        assert.equal(d.player, null, 'nothing to join');
        await d.quit();
        assert.equal(w.calls.at(-1), 'receiver.stop s2');
        w.clients[0].emit('status', {applications: [backdrop], volume: {level: 0.5, muted: false}});
        const before = w.calls.length;
        await assert.rejects(d.quit(), /^Error: tv: no app is running$/);
        assert.equal(w.calls.length, before, 'nothing was sent');
        d.stop();
    });

    test('stop: something that plays is stopped; with nothing playing there is nothing to stop; not knowing is a failure', async () => {
        // it plays: the device is asked, then told to stop
        const w = world({receiverStatus: {applications: [spotify], volume: {level: 0.5, muted: false}}});
        const {d} = device(w);
        await assert.rejects(d.stopMedia(), /^Error: tv is not connected$/, 'before the connection');
        d.connect();
        await tick();
        assert.equal(await d.stopMedia(), true);
        assert.deepEqual(w.calls.slice(-2), ['player.getStatus', 'player.stop']);
        // the app is still there, its session is idle or gone: nothing to stop, and the library's
        // stop() (which throws without a session) is not called
        for (const mediaStatus of [{playerState: 'IDLE', idleReason: 'FINISHED'}, undefined]) {
            w.mediaStatus = mediaStatus;
            assert.equal(await d.stopMedia(), false);
            assert.equal(w.calls.at(-1), 'player.getStatus');
        }
        // paused is not nothing: it is stopped
        w.mediaStatus = {playerState: 'PAUSED'};
        assert.equal(await d.stopMedia(), true);
        // what plays cannot be asked: that is not "nothing plays"
        w.mediaError = 'Invalid request: INVALID_COMMAND';
        await assert.rejects(d.stopMedia(), /^Error: Invalid request: INVALID_COMMAND$/);
        w.mediaError = null;
        // the idle screen: nothing is sent at all
        w.clients[0].emit('status', {applications: [backdrop], volume: {level: 0.5, muted: false}});
        const sent = w.calls.length;
        assert.equal(await d.stopMedia(), false);
        assert.equal(w.calls.length, sent);
        // an app whose media session cannot be joined: whether it plays is not known
        w.clients[0].emit('status', {applications: [netflix], volume: {level: 0.5, muted: false}});
        await assert.rejects(d.stopMedia(), /^Error: tv: nothing is playing that can be controlled$/);
        // gone: not connected is not "nothing plays"
        d.stop();
        await assert.rejects(d.stopMedia(), /^Error: tv is not connected$/);

        // connected, and the device has not said yet what runs: not the idle screen
        const quiet = world({silent: ['status']});
        const {d: d2} = device(quiet);
        d2.connect();
        await tick();
        assert.equal(d2.connected, true);
        await assert.rejects(d2.stopMedia(), /^Error: tv: nothing is playing that can be controlled$/);
        d2.stop();

        // the same after a reconnect: the idle screen of the connection before says nothing now
        const back = world();
        const {d: d3} = device(back);
        d3.connect();
        await tick();
        assert.equal(await d3.stopMedia(), false);
        back.silent = ['status'];
        back.clients[0].endedByDevice();
        await until('connected again', () => d3.connected);
        await assert.rejects(d3.stopMedia(), /^Error: tv: nothing is playing that can be controlled$/);
        d3.stop();
    });

    test('a device that does not give its status after connecting is not online', async () => {
        const w = world({statusError: 'Invalid request: INVALID_COMMAND'});
        const {d, events, warnings} = device(w);
        d.connect();
        await tick();
        assert.equal(d.connected, false);
        assert.deepEqual(
            events.map((e) => e[0]),
            ['online', 'offline'],
        );
        await until('keeps trying', () => w.clients.length >= 3);
        assert.deepEqual(
            warnings,
            ['tv: no receiver status after connecting: Invalid request: INVALID_COMMAND'],
            'said once, not at every attempt',
        );
        // it works again, and fails again later: a new streak is said again
        w.statusError = null;
        await until('online once the status comes', () => d.connected && events.at(-1)[0] === 'media');
        w.clients.at(-1).emit('error', new Error('Device timeout'));
        assert.deepEqual(warnings.slice(1), ['tv: Device timeout']);
        // and when the status never comes at all
        const mute = world({silent: ['status']});
        const {d: d2, events: e2, warnings: w2} = device(mute, {answerMs: 15, reconnectMs: 1000});
        d2.connect();
        await until('given up on this connection', () => e2.at(-1)?.[0] === 'offline');
        assert.equal(d2.connected, false);
        assert.deepEqual(w2, [
            'tv: no receiver status after connecting: no answer from tv to the status request within 0.015 s',
        ]);
        d2.stop();
        d.stop();
    });

    test('an app that does not give what plays is said; its own reports still count', async () => {
        const w = world({
            receiverStatus: {applications: [spotify], volume: {level: 0.5, muted: false}},
            mediaError: 'Invalid request: INVALID_MEDIA_SESSION_ID',
        });
        const {d, events, warnings} = device(w);
        d.connect();
        await tick();
        assert.deepEqual(warnings, ['tv: Spotify did not give what plays: Invalid request: INVALID_MEDIA_SESSION_ID']);
        assert.ok(d.player, 'the session stays joined');
        w.player.emit('status', {playerState: 'PLAYING', media: {metadata: {title: 'Song'}}});
        assert.equal(events.at(-1)[0], 'media');
        assert.equal(events.at(-1)[1].playerState, 'PLAYING');
        d.stop();
    });

    test('moving to another address reconnects there', async () => {
        const w = world();
        const {d} = device(w);
        d.connect();
        await tick();
        d.move('10.0.0.9');
        await tick();
        assert.equal(w.calls.filter((c) => c.startsWith('connect')).at(-1), 'connect 10.0.0.9:8009');
        assert.equal(d.connected, true);
        d.stop();
    });
});
