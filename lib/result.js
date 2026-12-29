/**
 * The result of every command. mqtt-interfaces-core hands a command to `onSet` and writes one
 * warn line when it fails; nothing goes back to who sent it. Wrapped in `withResult`, every
 * command on `<name>/set/<path…>` is answered exactly once on `<name>/result/<path…>`, when it
 * has settled:
 *
 *   {"ok": true, "ts": <epoch ms>}
 *   {"ok": false, "error": "<one line, why>", "ts": <epoch ms>}
 *
 * Not retained: it answers one command, it is not a state.
 */

/** The reason as one line. */
export function reason(err) {
    const text = err && err.message ? err.message : String(err);
    return text.split('\n')[0].trim() || 'failed';
}

/**
 * @param {(parts: string[], result: object) => void} publish sends the result for `set/<parts…>`
 * @param {(parts: string[], value: any, topic: string, raw: string) => any} handler the command handler; a throw or a rejection is a failed command
 * @param {{now?: () => number}} [options]
 * @returns {(parts: string[], value: any, topic: string, raw: string) => Promise<void>} for `onSet`
 */
export function withResult(publish, handler, {now = Date.now} = {}) {
    return async (parts, value, topic, raw) => {
        try {
            await handler(parts, value, topic, raw);
        } catch (err) {
            publish(parts, {ok: false, error: reason(err), ts: now()});
            // the adapter writes its warn line for what `onSet` throws
            throw err;
        }
        publish(parts, {ok: true, ts: now()});
    };
}
