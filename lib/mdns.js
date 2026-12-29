/**
 * What multicast-dns cannot do, said. It reports a group it cannot join on an interface and a
 * packet it cannot read as 'warning' events, which nothing listens to by default; a socket it
 * cannot open at all (the port is taken, no permission) is an 'error' event, which without a
 * listener ends the process with a stack trace and no word about mdns.
 */

/**
 * @param {import('node:events').EventEmitter} mdns the multicast-dns instance (bonjour.server.mdns)
 * @param {object} a
 * @param {object} a.log
 * @param {(err: Error) => void} a.fatal mdns cannot work at all
 */
export function watchMdns(mdns, {log, fatal}) {
    // a packet that does not parse can come with every announcement of some device: once per reason
    const said = new Set();
    mdns.on('warning', (err) => {
        const why = String((err && err.message) || err);
        if (!said.has(why)) {
            said.add(why);
            log.warn(`mdns: ${why} (said once); cast devices may not be found`);
        }
    });
    mdns.on('error', fatal);
}
