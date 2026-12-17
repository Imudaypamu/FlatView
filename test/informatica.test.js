'use strict';
/* Pasting Informatica layouts into the fixed-width layout editor. Run: node test/informatica.test.js */
const assert = require('assert');
const { parseLayoutText } = require('../media/core.js');

let passed = 0; let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); }
}
const simple = (r) => r.cols.map((c) => `${c.name}:${c.start}+${c.len}${c.dec ? '.' + c.dec : ''}`);

test('expression ports with SUBSTR, wrappers and implied decimals', () => {
  const r = parseLayoutText([
    "O_CUST_ID = LTRIM(RTRIM(SUBSTR(IN_RECORD, 1, 10)))",
    "O_CUST_NAME = SUBSTR(IN_RECORD,11,30)",
    "O_BALANCE = TO_DECIMAL(SUBSTR(IN_RECORD, 41, 9)) / 100",
    "O_RATE: TO_DECIMAL(SUBSTR(IN_RECORD, 50, 6)) * 0.0001",
    "O_OPEN_DT = TO_DATE(SUBSTR(IN_RECORD,56,4) || '-' || SUBSTR(IN_RECORD,60,2) || '-' || SUBSTR(IN_RECORD,62,2), 'YYYY-MM-DD')",
    "O_STATUS = IIF(ISNULL(SUBSTR(IN_RECORD, 0, 1)), 'X', 'Y')",
    "-- a comment with SUBSTR(IN_RECORD, 1, 1)",
    "O_REST = SUBSTR(IN_RECORD, 64)"
  ].join('\n'));
  assert.deepStrictEqual(simple(r), ['O_CUST_ID:1+10', 'O_CUST_NAME:11+30', 'O_BALANCE:41+9.2', 'O_RATE:50+6.4', 'O_OPEN_DT:56+8', 'O_STATUS:1+1']);
  assert.ok(r.warnings.some((w) => /O_REST.*no length/.test(w)));
  assert.ok(r.warnings.some((w) => /O_OPEN_DT.*joined/.test(w)));
});

test('port grid copied from the Expression editor (tab separated)', () => {
  const r = parseLayoutText('CUST_ID\tstring\t10\t0\tSUBSTR(REC,1,10)\nAMOUNT\tdecimal\t11\t2\tTO_DECIMAL(SUBSTR(REC,11,11))/100\n');
  assert.deepStrictEqual(simple(r), ['CUST_ID:1+10', 'AMOUNT:11+11.2']);
});

test('PowerCenter XML: flat file source definition', () => {
  const xml = `<SOURCE BUSINESSNAME ="" DATABASETYPE ="Flat File" NAME ="CUSTOMERS">
    <FLATFILE CODEPAGE ="MS1252" DELIMITED ="NO" LINESEQUENTIAL ="YES"/>
    <SOURCEFIELD BUSINESSNAME ="" DATATYPE ="string" LENGTH ="10" NAME ="CUST_ID" OFFSET ="0" PHYSICALLENGTH ="10" PHYSICALOFFSET ="0" PRECISION ="10" SCALE ="0"/>
    <SOURCEFIELD DATATYPE ="string" NAME ="CUST_NAME" OFFSET ="10" PHYSICALLENGTH ="30" PHYSICALOFFSET ="10" PRECISION ="30" SCALE ="0"/>
    <SOURCEFIELD DATATYPE ="number" NAME ="BALANCE" OFFSET ="40" PHYSICALLENGTH ="9" PHYSICALOFFSET ="40" PRECISION ="9" SCALE ="2"/>
  </SOURCE>
  <TRANSFORMATION NAME ="EXP_SPLIT" TYPE ="Expression">
    <TRANSFORMFIELD DATATYPE ="string" EXPRESSION ="SUBSTR(IN_REC, 1, 10)" NAME ="O_ID" PORTTYPE ="OUTPUT"/>
  </TRANSFORMATION>`;
  const r = parseLayoutText(xml);
  assert.deepStrictEqual(simple(r), ['CUST_ID:1+10', 'CUST_NAME:11+30', 'BALANCE:41+9']);
  assert.ok(r.warnings.some((w) => /source definition/.test(w)));
});

test('PowerCenter XML: expression transformation only, with escaped quotes', () => {
  const xml = `<TRANSFORMATION NAME ="EXP_PARSE" TYPE ="Expression">
    <TRANSFORMFIELD DATATYPE ="string" DEFAULTVALUE ="" EXPRESSION ="IN_REC" NAME ="IN_REC" PORTTYPE ="INPUT"/>
    <TRANSFORMFIELD DATATYPE ="string" EXPRESSION ="LTRIM(RTRIM(SUBSTR(IN_REC,1,8)))" NAME ="ACCT_NO" PORTTYPE ="OUTPUT"/>
    <TRANSFORMFIELD DATATYPE ="date/time" EXPRESSION ="TO_DATE(SUBSTR(IN_REC,9,8),&apos;YYYYMMDD&apos;)" NAME ="POST_DT" PORTTYPE ="OUTPUT"/>
    <TRANSFORMFIELD DATATYPE ="decimal" EXPRESSION ="TO_DECIMAL(SUBSTR(IN_REC,17,12))/100" NAME ="AMT" PORTTYPE ="OUTPUT"/>
  </TRANSFORMATION>`;
  assert.deepStrictEqual(simple(parseLayoutText(xml)), ['ACCT_NO:1+8', 'POST_DT:9+8', 'AMT:17+12.2']);
});

test('PowerCenter XML: fixed-width target fields laid out in order', () => {
  const xml = '<TARGETFIELD DATATYPE ="string" NAME ="A" PRECISION ="5" SCALE ="0"/><TARGETFIELD DATATYPE ="string" NAME ="B" PRECISION ="3" SCALE ="0"/>';
  assert.deepStrictEqual(simple(parseLayoutText(xml)), ['A:1+5', 'B:6+3']);
});

test('Designer column grid with header row (0-based physical offset)', () => {
  const grid = 'Column Name\tDatatype\tPrec\tScale\tNot Null\tKey Type\tShift Key\tPhysical Offset\tPhysical Length\n' +
    'CUST_ID\tstring\t10\t0\t\tNOT A KEY\tNo\t0\t10\nCUST_NAME\tstring\t30\t0\t\tNOT A KEY\tNo\t10\t30\nBALANCE\tnumber\t9\t2\t\tNOT A KEY\tNo\t40\t9\n';
  const r = parseLayoutText(grid);
  assert.deepStrictEqual(simple(r), ['CUST_ID:1+10', 'CUST_NAME:11+30', 'BALANCE:41+9']);
  assert.ok(r.warnings.some((w) => /counting from 0/.test(w)));
});

test('spec sheet with Start/End/Decimals headers, and plain layouts still work', () => {
  assert.deepStrictEqual(simple(parseLayoutText('Field Name,Start,End,Decimals\nID,1,6,0\nAMT,7,15,2\n')), ['ID:1+6', 'AMT:7+9.2']);
  assert.deepStrictEqual(simple(parseLayoutText('ID, 6\nNAME, 20\nAMT, 9')), ['ID:1+6', 'NAME:7+20', 'AMT:27+9']);
  assert.deepStrictEqual(simple(parseLayoutText('ID 1-6\nNAME 7-26')), ['ID:1+6', 'NAME:7+20']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
