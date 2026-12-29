import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createAdapter} from 'mqtt-interfaces-core';

import {CastBridge} from '../lib/bridge.js';
import {reason, withResult} from '../lib/result.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

describe('command results', () => {
    test('one result per command: ok, or the reason in one line, and the failure still thrown', async () => {
        const sent = [];
        const handler = async (parts, value) => {
            if (value === 'bad') {
                throw new Error('kitchen is not connected\n    at somewhere');
            }
        };
        const onSet = withResult((parts, result) => sent.push([parts.join('/'), result]), handler, {now: () => 1234});
        await onSet(['kitchen', 'volume'], 0.4);
        await assert.rejects(onSet(['kitchen', 'volume'], 'bad'), /kitchen is not connected/);
        assert.deepEqual(sent, [
            ['kitchen/volume', {ok: true, ts: 1234}],
            ['kitchen/volume', {ok: false, error: 'kitchen is not connected', ts: 1234}],
        ]);
        // a handler that throws before it returns a promise, and a throw that is not an Error
        const sync = withResult(
            (parts, result) => sent.push([parts.join('/'), result]),
            () => {
                throw 'no';
            },
            {now: () => 5},
        );
        await assert.rejects(sync(['x'], 1));
        assert.deepEqual(sent.at(-1), ['x', {ok: false, error: 'no', ts: 5}]);
        assert.equal(reason(''), 'failed', 'a result never comes without a reason');
    });

    test('on the wire: set/<path> is answered on result/<path>, not retained, the warn line stays', async () => {
        // the adapter as index.js makes it, on an MQTT client that only records
        const client = new EventEmitter();
        client.published = [];
        client.publish = (topic, payload, options) => client.published.push([topic, payload, options]);
        client.subscribe = () => {};
        const warnings = [];
        let bridge = null;
        const adapter = createAdapter({
            pkg: {name: 'chromecast2mqtt', version: '0.0.0'},
            config: {
                name: 'chromecast',
                mqttUrl: 'mqtt://fake',
                jsonPayloads: true,
                haDiscovery: false,
                statsInterval: 0,
            },
            log: {...log, warn: (...words) => warnings.push(words.join(' '))},
            deviceLabel: 'cast',
            onSet: withResult(
                (parts, result) => adapter.publish(adapter.topic('result', ...parts), result),
                (parts, value) => bridge.handleSet(parts, value),
            ),
            subscriptions: {'status/+/online': ([key], value) => bridge.onRetainedOnline(key, value)},
            mqttConnect: () => client,
        });
        const volumes = [];
        bridge = new CastBridge({
            adapter,
            config: {discovery: false, deviceTopics: 'name', devices: 'kitchen=10.0.0.5'},
            createCast: () => ({
                connected: false,
                on() {},
                connect() {},
                stop() {},
                async setVolume(level) {
                    volumes.push(level);
                },
                async play() {
                    throw new Error('kitchen: nothing is playing that can be controlled');
                },
            }),
            log,
        });
        adapter.start();
        bridge.start();
        client.emit('connect');
        const results = () =>
            client.published
                .filter(([topic]) => topic.startsWith('chromecast/result/'))
                .map(([topic, payload, options]) => [topic, JSON.parse(payload), options]);
        const settled = () => new Promise((r) => setImmediate(r));

        client.emit('message', 'chromecast/set/kitchen/volume', Buffer.from('40'));
        await settled();
        client.emit('message', 'chromecast/set/kitchen/player_state', Buffer.from('play'));
        await settled();
        client.emit('message', 'chromecast/set/garage/volume', Buffer.from('40'));
        await settled();
        client.emit('message', 'chromecast/set/kitchen/colour', Buffer.from('red'));
        await settled();

        assert.deepEqual(volumes, [0.4]);
        const got = results();
        assert.deepEqual(
            got.map(([topic, result]) => [topic, result.ok, result.error]),
            [
                ['chromecast/result/kitchen/volume', true, undefined],
                ['chromecast/result/kitchen/player_state', false, 'kitchen: nothing is playing that can be controlled'],
                ['chromecast/result/garage/volume', false, 'unknown device garage'],
                ['chromecast/result/kitchen/colour', false, 'unknown item kitchen/colour'],
            ],
        );
        for (const [, result, options] of got) {
            assert.equal(typeof result.ts, 'number');
            assert.ok(!options.retain, 'a result is not a state');
        }
        assert.equal(warnings.filter((line) => line.includes('failed:')).length, 3, 'the log keeps its warn lines');

        // the other subscription of index.js: "online" a crashed run left for a device not found again
        const online = (key) =>
            client.published
                .filter(([topic]) => topic === `chromecast/status/${key}/online`)
                .map(([, payload]) => JSON.parse(payload).val);
        client.emit('message', 'chromecast/status/garage/online', Buffer.from('{"val":true,"ts":1,"lc":1}'));
        await settled();
        assert.deepEqual(online('garage'), [false]);
        bridge.stop();
    });
});
