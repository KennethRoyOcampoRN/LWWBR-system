import { keepServerLog } from './lib/serverLog.js';

// The log first, and the server only then: loaded the ordinary way, a server
// that can't start (a package not installed, a setting missing from .env)
// would fail before there was anywhere to write why.
keepServerLog();
await import('./server.js');
