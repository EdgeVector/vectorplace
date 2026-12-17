// Run on the isolated org owner with the People grant and its verified release.
import { peopleFromRelease } from '../src/people-client.ts';

const { LASTDB_HOME, LASTDB_DEV_ACTIVE } = process.env;
if (!LASTDB_HOME || LASTDB_DEV_ACTIVE !== '1') throw new Error('A LastDB dev session is required.');
const { client, version } = peopleFromRelease(process.argv[2]!, LASTDB_HOME);
await client.listCircles();
console.log(`People ${version} client read circles through its release CLI.`);
