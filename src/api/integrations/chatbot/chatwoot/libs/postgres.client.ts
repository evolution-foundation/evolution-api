import { Chatwoot, configService } from '@config/env.config';
import { Logger } from '@config/logger.config';
import postgresql from 'pg';

const { Pool } = postgresql;

class Postgres {
  private logger = new Logger('Postgres');
  private pool;
  private connected = false;

  getConnection(connectionString: string) {
    if (this.connected) {
      return this.pool;
    } else {
      this.pool = new Pool({
        connectionString,
        ssl: {
          rejectUnauthorized: false,
        },
      });

      // Chatwoot's timestamp columns have no time zone and are read as UTC, so
      // NOW() and to_timestamp() must not follow the server's own time zone. Set
      // on every new connection, as Rails does, so an `options` parameter in the
      // connection URI cannot leave it out; pg runs it before any pooled query.
      this.pool.on('connect', (client) => {
        client.query("SET TIME ZONE 'UTC'").catch((e) => {
          this.logger.error('could not set the Chatwoot session time zone to UTC: ' + e);
        });
      });

      this.pool.on('error', () => {
        this.logger.error('postgres disconnected');
        this.connected = false;
      });

      try {
        this.connected = true;
      } catch (e) {
        this.connected = false;
        this.logger.error('postgres connect exception caught: ' + e);
        return null;
      }

      return this.pool;
    }
  }

  getChatwootConnection() {
    const uri = configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

    return this.getConnection(uri);
  }
}

export const postgresClient = new Postgres();
