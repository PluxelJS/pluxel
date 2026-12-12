import { cli, define } from 'gunshi'
import { agentHostCommands } from '@pluxel/agent-sdk/internal/cli'

const agent = define({ name: 'agent', subCommands: agentHostCommands })

export function runAgentCommand(args: string[]) {
	return cli(['agent', ...args], {}, { subCommands: { agent } })
}
