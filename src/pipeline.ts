import { SessionResult } from './proxy/session';
import { WasteClassifier } from './waste/classifier';
import { EventLog } from './store/eventLog';
import { Aggregates } from './store/aggregates';

/** Session result → classify → persist → aggregate. One instance per activation. */
export class Pipeline {
  constructor(
    private readonly classifier: WasteClassifier,
    private readonly eventLog: EventLog,
    private readonly aggregates: Aggregates
  ) {}

  handle(result: SessionResult): void {
    const corrections = this.classifier.classify(result);
    this.eventLog.append(result.event);
    this.aggregates.apply(result.event);
    for (const c of corrections) {
      this.eventLog.append(c);
      this.aggregates.apply(c);
    }
  }
}
