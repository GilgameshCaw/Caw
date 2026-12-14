import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
const dependencyRoot=process.env.CAW_SOLIDITY_RUNTIME;
if(!dependencyRoot) throw Error('Set CAW_SOLIDITY_RUNTIME to the directory where the pinned test dependencies are installed.');
const require=createRequire(resolve(dependencyRoot,'package.json'));
const solc=require('solc');
const {EVM}=require('@ethereumjs/evm');
const {Interface,getBytes}=require('ethers');
if(!solc.version().startsWith('0.8.20+')) throw Error('Unexpected Solidity compiler version');
const fixture=JSON.parse(readFileSync(new URL('./humbabacaw-wire-vectors.json',import.meta.url),'utf8'));
const name='humbabacaw-digest-harness.sol';
const content=readFileSync(new URL('./humbabacaw-digest-harness.sol',import.meta.url),'utf8');
const output=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{[name]:{content}},settings:{
  evmVersion:'paris',outputSelection:{'*':{'*':['abi','evm.deployedBytecode.object']}}
}})));
assert.deepEqual((output.errors??[]).filter(e=>e.severity==='error').map(e=>e.formattedMessage),[]);
const artifact=output.contracts[name].CawDigestHarness;
const abi=new Interface(artifact.abi);
const vm=await EVM.create();
const code=getBytes('0x'+artifact.evm.deployedBytecode.object);
for(const row of fixture) {
 const {context,action,expected}=row;
 const a={...action,amounts:action.amounts.map(BigInt),text:Buffer.from(action.textHex,'hex')};
 const data=getBytes(abi.encodeFunctionData('digests',[context.chainId,context.contract,a]));
 const ret=await vm.runCode({code,data,gasLimit:5_000_000n});
 assert.equal(ret.exceptionError,undefined,row.name);
 const [domain,act,full]=abi.decodeFunctionResult('digests',ret.returnValue).map(x=>x.slice(2));
 assert.deepEqual([domain,act,full],[expected.domainHash,expected.actionHash,expected.digest],row.name);
 console.log(`PASS ${row.name}: all three digests match`);
}
console.log(`${fixture.length} Solidity/EVM cases passed; compiler ${solc.version()}; no RPC or network deployment`);
