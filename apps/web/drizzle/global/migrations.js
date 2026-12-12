import journal from './meta/_journal.json';
import m0000 from './0000_burly_korvac.sql';
import m0001 from './0001_chat_threads.sql';
import m0002 from './0002_application_settings.sql';
import m0003 from './0003_central_agents.sql';
import m0004 from './0004_thread_sharing.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003,
m0004
    }
  }
  