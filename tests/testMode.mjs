import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const dir=mkdtempSync(join(tmpdir(),'devfix-tests-'));
Object.assign(process.env,{
  NODE_ENV:'test', DATABASE_PATH:join(dir,'test.json'),GEMINI_API_KEY:'',
  REQUIRE_GEMINI:'false', AI_PROVIDER:'static', DEVFIX_PYTHON_RUNNER:'',
  DEVFIX_PR_TOKEN:'', GITHUB_TOKEN:'', SEED_DEMO_USER:'false',ENABLE_SOURCE_MUTATION:'false',
});
process.once('exit',()=>rmSync(dir,{recursive:true,force:true}));
