import * as assert from 'assert';
import { format_call_details } from '../commands/register_commands';
import { llm_call } from '../types';

const call = (overrides: Partial<llm_call>): llm_call => ({
    line: 12,
    provider: 'openai',
    model: 'gpt-4o',
    prompt_text: 'hello',
    estimated_tokens: 2,
    estimated_cost: 0.000005,
    ...overrides
});

suite('call details', () => {
    test('shows the cost when it is known', () => {
        assert.ok(format_call_details(call({})).includes('Cost: ~$0.000005'));
    });

    test('shows a known cost of zero as $0, not unknown', () => {
        assert.ok(format_call_details(call({ estimated_cost: 0 })).includes('Cost: ~$0.000000'));
    });

    test('shows the cost and model as unknown when a call has neither', () => {
        const details = format_call_details(call({ provider: 'stripe', model: null, prompt_text: '', estimated_cost: null }));

        assert.ok(details.includes('stripe • model not specified'));
        assert.ok(details.includes('Cost: unknown'));
        assert.ok(!details.includes('$'));
    });
});
