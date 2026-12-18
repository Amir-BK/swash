/** Creates the synthesiser node in any audio context, live or offline. */
import workletUrl from './worklet.ts?worker&url';
import { PROCESSOR_NAME, type SynthOptions } from './protocol.ts';

const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

/** Loads the worklet module once per context. A failed load may be tried again. */
function load(context: BaseAudioContext): Promise<void> {
  let module = loaded.get(context);
  if (!module) {
    module = context.audioWorklet.addModule(workletUrl);
    loaded.set(context, module);
    module.catch(() => loaded.delete(context));
  }
  return module;
}

export async function createSynthNode(context: BaseAudioContext, options: SynthOptions = {}): Promise<AudioWorkletNode> {
  await load(context);
  return new AudioWorkletNode(context, PROCESSOR_NAME, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: options,
  });
}
