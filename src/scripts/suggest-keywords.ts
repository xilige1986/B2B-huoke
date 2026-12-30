/** 面板关键词建议脚本：stdin 读 JSON 参数，结果写到 OUT_FILE 指定的临时文件 */
import dotenv from 'dotenv';
dotenv.config();
import fs from 'fs';
import { suggestBuyerKeywords, KeywordSuggestParams } from '../skills/ai/keyword-suggest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const license = require('../../server/license') as { assertLicense: () => unknown };

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', async () => {
  try {
    license.assertLicense();
    const params: KeywordSuggestParams = JSON.parse(input || '{}');
    const result = await suggestBuyerKeywords(params);
    const out = process.env.OUT_FILE;
    if (out) fs.writeFileSync(out, JSON.stringify(result), 'utf8');
    else process.stdout.write(JSON.stringify(result));
  } catch (err: any) {
    process.stderr.write(String(err?.message || err) + '\n');
    process.exit(1);
  }
});
