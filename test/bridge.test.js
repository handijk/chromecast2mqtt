import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {CastBridge} from '../lib/bridge.js';

const quiet = {info() {}, warn() {}, debug() {}, error() {}};
const log = quiet;

/** A CastDevice as the bridge sees it: events in, calls out. */
class FakeCast extends EventEmitter {
    constructor(device, calls) {
        super();
        this.device = device;
        this.calls = calls;
        this.connected = false;
    }
    connect() {
        this.calls.push(`${this.device.key}: connect ${this.device.host}`);
    }
    move(host) {
        this.calls.push(`${this.device.key}: move ${host}`);
    }
    online() {
        this.connected = true;
        this.emit('online');
    }
    offline() {
        this.connected = false;
        this.emit('offline');
    }
    async setVolume(level) {
        this.calls.push(`${this.device.key}: volume ${level}`);
    }
    async setMuted(m) {
        this.calls.push(`${this.device.key}: muted ${m}`);
    }
    async play() {
        this.calls.push(`${this.device.key}: play`);
    }
    async pause() {
        this.calls.push(`${this.device.key}: pause`);
    }
    async stopMedia() {
        this.calls.push(`${this.device.key}: stop`);
        return this.playing === true;
    }
    async seek(s) {
        this.calls.push(`${this.device.key}: seek ${s}`);
    }
    async load(media, {autoplay}) {
        this.calls.push(`${this.device.key}: load ${media.contentId} ${autoplay}`);
    }
    async quit() {
        this.calls.push(`${this.device.key}: quit`);
    }
    stop() {
        this.calls.push(`${this.device.key}: stopped`);
    }
}

function fakeAdapter() {
    const status = new Map();
    let discoveries = 0;
    return {
        log,
        status,
        connected: null,
        get discoveries() {
            return discoveries;
        },
        pubStatus(item, value) {
            status.set(item, value);
        },
        clearStatus(item) {
            status.delete(item);
        },
        setDeviceConnected(v) {
            this.connected = v;
        },
        markDiscoveryDirty() {},
        publishDiscovery() {
            discoveries++;
        },
    };
}

function makeBridge(config = {}, log = quiet) {
    const adapter = fakeAdapter();
    const calls = [];
    const casts = new Map();
    const browser = new EventEmitter();
    browser.updates = 0;
    browser.update = () => browser.updates++;
    browser.stop = () => calls.push('browser stopped');
    const bridge = new CastBridge({
        adapter,
        config: {discovery: true, deviceTopics: 'name', reconnectInterval: 10, positionInterval: 0, ...config},
        createCast: (device) => {
            const cast = new FakeCast(device, calls);
            casts.set(device.key, cast);
            return cast;
        },
        createBrowser: () => browser,
        log,
    });
    return {bridge, adapter, calls, casts, browser};
}

const service = (fn, id, host) => ({
    name: `${fn}-${id}`,
    port: 8009,
    addresses: [host],
    txt: {fn, id, md: 'Chromecast'},
});

describe('bridge', () => {
    test('an mdns device becomes a connection and status items; its events become items', () => {
        const {bridge, adapter, calls, casts} = makeBridge();
        bridge.start();
        assert.equal(adapter.connected, false);
        bridge.browser.emit('up', service('Living Room', 'abc', '10.0.0.1'));
        assert.deepEqual(calls, ['living_room: connect 10.0.0.1']);
        assert.equal(adapter.status.get('living_room/online'), false);
        assert.equal(adapter.status.get('living_room/name'), 'Living Room');
        assert.equal(adapter.status.get('living_room/model'), 'Chromecast');
        assert.equal(adapter.discoveries, 1);
        const cast = casts.get('living_room');
        cast.online();
        assert.equal(adapter.status.get('living_room/online'), true);
        assert.equal(adapter.connected, true);
        cast.emit('receiver', {
            applications: [{appId: 'CC32E753', displayName: 'Spotify'}],
            volume: {level: 0.5, muted: false},
        });
        assert.equal(adapter.status.get('living_room/app'), 'Spotify');
        assert.equal(adapter.status.get('living_room/volume'), 0.5);
        cast.emit('media', {playerState: 'PLAYING', media: {metadata: {title: 'Song', artist: 'Band'}}});
        assert.equal(adapter.status.get('living_room/player_state'), 'PLAYING');
        assert.equal(adapter.status.get('living_room/title'), 'Song');
        cast.offline();
        assert.equal(adapter.status.get('living_room/online'), false);
        assert.equal(adapter.status.get('living_room/player_state'), 'IDLE');
        assert.equal(adapter.status.get('living_room/app'), null);
        assert.equal(adapter.connected, false);
        assert.deepEqual(
            bridge.deviceList().map((d) => [d.key, d.name, d.items.title]),
            [['living_room', 'Living Room', null]],
        );
    });

    test('a device seen again at another address moves; pinned devices need no mdns', () => {
        const {bridge, calls} = makeBridge({discovery: false, devices: 'tv=10.0.0.3'});
        bridge.start();
        assert.equal(bridge.browser, null);
        assert.deepEqual(calls, ['tv: connect 10.0.0.3']);
        bridge.seen({id: null, name: 'tv', host: '10.0.0.3', port: 8009});
        assert.equal(calls.length, 1, 'the same device again is nothing new');
        bridge.seen({id: null, name: 'tv', host: '10.0.0.4', port: 8009});
        assert.equal(calls.at(-1), 'tv: move 10.0.0.4');
    });

    test('a stop succeeds with or without something playing, and the log says which', async () => {
        const lines = [];
        const {bridge, casts} = makeBridge({}, {...quiet, info: (line) => lines.push(line)});
        bridge.start();
        bridge.browser.emit('up', service('Kitchen', 'k1', '10.0.0.5'));
        lines.length = 0;
        casts.get('kitchen').playing = true;
        await bridge.handleSet(['kitchen', 'player_state'], 'stop');
        casts.get('kitchen').playing = false;
        await bridge.handleSet(['kitchen', 'player_state'], 'stop');
        assert.deepEqual(lines, ['Kitchen: stop', 'Kitchen: stop, and nothing was playing']);
        bridge.stop();
    });

    test('commands go to the right device; unknown devices and items are refused', async () => {
        const {bridge, calls} = makeBridge();
        bridge.start();
        bridge.browser.emit('up', service('Kitchen', 'k1', '10.0.0.5'));
        bridge.browser.emit('up', service('Living Room', 'l1', '10.0.0.1'));
        await bridge.handleSet(['kitchen', 'volume'], 40);
        await bridge.handleSet(['living_room', 'muted'], 'true');
        await bridge.handleSet(['living_room', 'player_state'], 'pause');
        await bridge.handleSet(['living_room', 'seek'], 10);
        await bridge.handleSet(['kitchen', 'play'], 'https://h/radio.aac');
        await bridge.handleSet(['kitchen', 'quit'], '');
        assert.deepEqual(calls.slice(2), [
            'kitchen: volume 0.4',
            'living_room: muted true',
            'living_room: pause',
            'living_room: seek 10',
            'kitchen: load https://h/radio.aac true',
            'kitchen: quit',
        ]);
        await assert.rejects(bridge.handleSet(['garage', 'volume'], 1), /unknown device/);
        await assert.rejects(bridge.handleSet(['kitchen', 'colour'], 1), /unknown item/);
        bridge.stop();
        assert.ok(calls.includes('kitchen: stopped') && calls.includes('browser stopped'));
    });

    test('stopping leaves no device online on the broker', () => {
        const {bridge, adapter, casts} = makeBridge();
        bridge.start();
        bridge.browser.emit('up', service('Kitchen', 'k1', '10.0.0.5'));
        bridge.browser.emit('up', service('Living Room', 'l1', '10.0.0.1'));
        casts.get('kitchen').online();
        casts.get('living_room').online();
        assert.equal(adapter.status.get('kitchen/online'), true);
        bridge.stop();
        assert.equal(adapter.status.get('kitchen/online'), false);
        assert.equal(adapter.status.get('living_room/online'), false);
    });

    test('"online" left on the broker by an earlier run is set right', () => {
        const said = [];
        const {bridge, adapter, casts} = makeBridge({}, {...quiet, info: (line) => said.push(line)});
        bridge.start();
        bridge.browser.emit('up', service('Kitchen', 'k1', '10.0.0.5'));
        // a device this run never found, and one it found but has no connection to
        bridge.onRetainedOnline('garage', true);
        bridge.onRetainedOnline('kitchen', true);
        assert.equal(adapter.status.get('garage/online'), false);
        assert.equal(adapter.status.get('kitchen/online'), false);
        assert.equal(said.filter((line) => line.includes('set to false')).length, 2);
        // what is right stays: a connected device, and anything that is not `true`
        casts.get('kitchen').online();
        adapter.status.clear();
        bridge.onRetainedOnline('kitchen', true);
        bridge.onRetainedOnline('garage', false);
        bridge.onRetainedOnline('attic', undefined);
        assert.equal(adapter.status.size, 0);
    });

    test('a device mdns announces without an address is said, not dropped unseen', () => {
        const warnings = [];
        const {bridge, calls} = makeBridge({}, {...quiet, warn: (line) => warnings.push(line)});
        bridge.start();
        bridge.browser.emit('up', {name: 'Attic-a1', port: 8009, addresses: [], txt: {fn: 'Attic', id: 'a1'}});
        assert.deepEqual(calls, []);
        assert.deepEqual(warnings, ['mdns: "Attic" announced itself without an address; it is not connected']);
    });
});
