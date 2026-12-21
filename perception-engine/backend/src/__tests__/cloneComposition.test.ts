import {describe,it,expect} from 'vitest';
import {cloneList,cloneCompletion,composeCloneFanout,normalizationRules,CloneError} from '../cloneComposition.js';
const allocation = {cloneId:'template.cpp-1.env-a',envelopeId:'env-a',generation:2,block:{offset:20480,length:64},input:{offset:20480,length:2},output:{offset:20496,length:4},fanout:{offset:20512,length:7}};
const rules=[{outputElement:0,op:'copy'},{outputElement:1,op:'eq',value:.5},{outputElement:2,op:'ne',value:0},{outputElement:3,op:'lt',value:.5},{outputElement:0,op:'lte',value:.25},{outputElement:1,op:'gt',value:.75},{outputElement:2,op:'gte',value:.75}];
const machine={metadata:{interconnections:[{type:'published-domain-bus-producer',targetInputElements:[9,2,11,4],fanoutNormalization:rules.slice(0,4)},{type:'published-domain-bus-producer',targetInputElements:[9,7,4],fanoutNormalization:rules.slice(4)}]}};
describe('private clone composition',()=>{
 it('uses authored predicates in edge order and never writes shared cells',()=>{
  const cs=cloneList({clones:[allocation]});const input=new Array(20544).fill(.125);input.splice(20496,4,.25,.5,.75,1);
  const out=composeCloneFanout(input,cs,new Map([[allocation.cloneId,machine]]));
  expect(out.slice(20512,20519)).toEqual([.25,1,1,0,1,0,1]);
  expect(out.slice(0,20512)).toEqual(input.slice(0,20512));expect(out.slice(20519)).toEqual(input.slice(20519));
 });
 it('rejects missing rules, unknown operators, out-of-width indices and mismatched counts',()=>{
  const c=cloneList({clones:[allocation]})[0];
  for(const change of [undefined,[],[{outputElement:0,op:'eval'}],rules.map((r,i)=>i? r:{outputElement:4,op:'copy'})]){
   const m={metadata:{interconnections:[{type:'published-domain-bus-producer',targetInputElements:new Array(7).fill(0),fanoutNormalization:change}]}};
   expect(()=>normalizationRules(c,m)).toThrow(CloneError);
  }
 });
 it('routes by live clone identity, overriding template mapping without mutating the request',()=>{
  const body={cloneId:allocation.cloneId,generation:2,envelopeId:'env-a',values:[1,0],sourceMappingId:'template'};
  const out=cloneCompletion(body,cloneList({clones:[allocation]}))!;
  expect(out.region).toEqual(allocation.input);expect(out.sensorId).toBe(`clone-completion:${allocation.cloneId}/2`);expect(body).not.toHaveProperty('region');
 });
 it.each([{generation:1},{generation:true},{generation:2.5},{cloneId:'unknown'},{envelopeId:'wrong'},{region:{offset:0,length:2}},{values:[1]},{values:[1,Infinity]}])('refuses invalid or stale completion %j',change=>{
  expect(()=>cloneCompletion({cloneId:allocation.cloneId,generation:2,values:[1,0],...change},cloneList({clones:[allocation]}))).toThrow(CloneError);
 });
 it('keeps ordinary completion mapping independent of clone routing',()=>expect(cloneCompletion({values:[1]},[])).toBeUndefined());
});
