export type Logger = {
	warn: (message: string) => void
	error: (error: unknown) => void
}
