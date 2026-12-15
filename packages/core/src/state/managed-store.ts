import { Store } from '../store'

/** Native subscriptions see a revision only after it has been accepted by the writer. */
export class ManagedStore<T> extends Store<T> {
	constructor(
		initial: T,
		private readonly prepareAndRecord: (next: T, previous: T) => T,
	) {
		super(initial)
	}

	override setState(updater: (previous: T) => T): void {
		super.setState((previous) => {
			const next = updater(previous)
			return Object.is(next, previous) ? previous : this.prepareAndRecord(next, previous)
		})
	}

	replaceExternal(value: T): void {
		super.setState(() => value)
	}
}
