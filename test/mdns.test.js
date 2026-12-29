import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {watchMdns} from '../lib/mdns.js';

describe('mdns', () => {
    test('what mdns cannot do is said once per reason; what stops it altogether is handed on', () => {
        const mdns = new EventEmitter();
        const warnings = [];
        const fatal = [];
        watchMdns(mdns, {log: {warn: (line) => warnings.push(line)}, fatal: (err) => fatal.push(err.message)});
        mdns.emit('warning', new Error('addMembership EADDRNOTAVAIL'));
        mdns.emit('warning', new Error('addMembership EADDRNOTAVAIL'));
        mdns.emit('warning', new Error('Cannot decode name (bad pointer)'));
        assert.deepEqual(warnings, [
            'mdns: addMembership EADDRNOTAVAIL (said once); cast devices may not be found',
            'mdns: Cannot decode name (bad pointer) (said once); cast devices may not be found',
        ]);
        // without a listener this emit would throw: the process ended with a stack trace
        mdns.emit('error', new Error('bind EADDRINUSE 0.0.0.0:5353'));
        assert.deepEqual(fatal, ['bind EADDRINUSE 0.0.0.0:5353']);
    });
});
