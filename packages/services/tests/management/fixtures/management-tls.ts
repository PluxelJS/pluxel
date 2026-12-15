import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import NativeWebSocket from 'crossws/websocket'

// Crossws forwards the third argument to ws on Node.
const HeaderWebSocket = NativeWebSocket as typeof NativeWebSocket & {
	new (
		url: string,
		protocols: string[],
		options: { headers: Record<string, string>; ca: string },
	): WebSocket
}

export async function createManagementTls(directory: string) {
	const address = Object.values(networkInterfaces())
		.flat()
		.find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address
	if (!address)
		throw new Error('A non-loopback IPv4 interface is required to verify provider authentication')
	const certificate = join(directory, 'certificate.pem')
	const keyFile = join(directory, 'key.pem')
	await promisify(execFile)('openssl', [
		'req',
		'-x509',
		'-newkey',
		'ec',
		'-pkeyopt',
		'ec_paramgen_curve:prime256v1',
		'-nodes',
		'-keyout',
		keyFile,
		'-out',
		certificate,
		'-days',
		'1',
		'-subj',
		'/CN=Pluxel Test',
		'-addext',
		`subjectAltName=IP:${address}`,
	])
	const [cert, key] = await Promise.all([readFile(certificate, 'utf8'), readFile(keyFile, 'utf8')])
	return {
		address,
		certificate,
		tls: { cert, key },
		socket(endpoint: string, url: string): WebSocket {
			return new HeaderWebSocket(url, [], { headers: { origin: endpoint }, ca: cert })
		},
	}
}
