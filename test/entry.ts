// Bundled facade for integration tests (nothing here may import 'vscode').
export { startProxy } from '../src/proxy/server';
export { WasteClassifier } from '../src/waste/classifier';
export { Aggregates } from '../src/store/aggregates';
export { EventLog, localDate } from '../src/store/eventLog';
export { Pipeline } from '../src/pipeline';
export { TranscriptParser } from '../src/watch/transcriptParser';
export { TranscriptWatcher } from '../src/watch/transcriptWatcher';
