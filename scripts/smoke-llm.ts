import { OpenAIProvider } from '../src/ai/openai-provider.ts';

async function main(): Promise<void> {
  const prompt = process.argv.slice(2).join(' ') || 'Say hello in one short sentence and mention 2+2.';
  const provider = new OpenAIProvider();

  console.error(`Model: ${provider.model}`);
  console.error(`Prompt: ${prompt}\n---`);

  for await (const event of provider.stream({
    messages: [{ role: 'user', content: prompt }],
  })) {
    switch (event.type) {
      case 'text_delta':
        process.stdout.write(event.delta);
        break;
      case 'done':
        process.stdout.write('\n---\n');
        console.log('stopReason:', event.message.stopReason);
        console.log('usage:', JSON.stringify(event.message.usage ?? null));
        break;
      case 'error':
        console.error('\nStream error:', event.error.message);
        process.exitCode = 1;
        break;
    }
  }
}

void main();
