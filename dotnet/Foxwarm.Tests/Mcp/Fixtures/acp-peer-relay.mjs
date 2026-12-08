// Controlled ACP child. It relays its stdio to the test process, which plays the agent; it never
// invokes a model or reads account credentials.
import net from 'node:net'

const socketPath = process.env.FOXWARM_ACP_PEER_SOCKET
const socket = net.createConnection(socketPath)
socket.on('error', () => process.exit(70))
socket.on('connect', () => {
  socket.write(
    JSON.stringify({
      args: process.argv.slice(2),
      cwd: process.cwd(),
      pid: process.pid,
      claudeCodeExecutable: process.env.CLAUDE_CODE_EXECUTABLE ?? null,
    }) + '\n',
  )
  process.stdin.pipe(socket, { end: false })
  process.stdin.on('end', () => socket.end())
  socket.pipe(process.stdout)
})
socket.on('end', () => process.stdout.end(() => process.exit(0)))
