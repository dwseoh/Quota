import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectLlmCallsFromGraph } from '../analysis/collect_llm_calls';
import { indexWorkspace, initializeParser } from '../parser';

const javaClass = (body: string, imports = '') => `${imports}
public class Service {
    public void run() {
        ${body}
    }
}
`;

const csClass = (body: string, imports = '') => `${imports}
public class Service
{
    public async Task Run()
    {
        ${body}
    }
}
`;

const goFile = (imports: string, body: string) => `package main

${imports}

func run() {
	${body}
}
`;

const pom = (groupId: string) =>
    `<project><dependencies><dependency><groupId>${groupId}</groupId></dependency></dependencies></project>`;

const csproj = (packageId: string) =>
    `<Project><ItemGroup><PackageReference Include="${packageId}" Version="1.0.0" /></ItemGroup></Project>`;

// indexes a throwaway project and returns the distinct providers of the reported calls
async function detectProviders(files: Record<string, string>): Promise<string[]> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-lang-'));
    try {
        for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(root, name), content);
        }
        await initializeParser(root);
        const calls = collectLlmCallsFromGraph(await indexWorkspace(root));
        return [...new Set(calls.map(c => c.provider))].sort();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

suite('provider detection by language', () => {
    const cases: [name: string, files: Record<string, string>, expected: string[]][] = [
        ['go openai', {
            'main.go': goFile('import (\n\t"context"\n\t"github.com/openai/openai-go/v2"\n)', 'client.Chat.Completions.New(ctx, params)')
        }, ['openai']],
        ['go community openai', {
            'main.go': goFile('import "github.com/sashabaranov/go-openai"', 'client.CreateChatCompletion(ctx, req)')
        }, ['openai']],
        ['go anthropic', {
            'main.go': goFile('import "github.com/anthropics/anthropic-sdk-go"', 'client.Messages.New(ctx, params)')
        }, ['anthropic']],
        ['go aliased import', {
            'main.go': goFile('import ai "github.com/openai/openai-go"', 'client.Chat.Completions.New(ctx, params)')
        }, ['openai']],
        ['go call split across lines', {
            'main.go': goFile('import "github.com/openai/openai-go"', 'client.Chat.\n\t\tCompletions.\n\t\tNew(ctx, params)')
        }, ['openai']],
        ['java openai', {
            'Service.java': javaClass('client.chat().completions().create(params);', 'import com.openai.client.OpenAIClient;')
        }, ['openai']],
        ['java call split across lines', {
            'Service.java': javaClass('client.chat()\n            .completions()\n            .create(params);', 'import com.openai.client.OpenAIClient;')
        }, ['openai']],
        ['java anthropic', {
            'Service.java': javaClass('client.messages().create(params);', 'import com.anthropic.client.AnthropicClient;')
        }, ['anthropic']],
        ['csharp openai', {
            'Service.cs': csClass('await chat.CompleteChatAsync("hi");', 'using OpenAI.Chat;')
        }, ['openai']],
        ['csharp azure openai', {
            'Service.cs': csClass('chat.CompleteChat("hi");', 'using Azure.AI.OpenAI;')
        }, ['openai']],
        ['csharp anthropic', {
            'Service.cs': csClass('await client.Messages.Create(parameters);', 'using Anthropic;')
        }, ['anthropic']],
        ['csharp openai responses from a getter', {
            'Service.cs': csClass('await openAi.GetOpenAIResponseClient("gpt-4o").CreateResponseAsync("hi");', 'using OpenAI;')
        }, ['openai']],
        ['unrelated generator next to semantic kernel', {
            'Service.cs': csClass('await _invoices.GenerateAsync(order);', 'using Microsoft.SemanticKernel;\nusing Stripe;')
        }, ['stripe']],
        ['csharp semantic kernel field', {
            'Service.cs': csClass('await _kernel.InvokeAsync<string>(plan);', 'using Microsoft.SemanticKernel;')
        }, ['langchain']],
        ['java vertex ai chat', {
            'Service.java': javaClass('session.sendMessage("hi");', 'import com.google.cloud.vertexai.generativeai.ChatSession;')
        }, ['vertex-ai']],

        ['pom.xml only', { 'pom.xml': pom('com.openai'), 'Service.java': javaClass('client.chat().completions().create(params);') }, ['openai']],
        ['build.gradle only', {
            'build.gradle': "dependencies { implementation 'com.anthropic:anthropic-java:2.0.0' }",
            'Service.java': javaClass('client.messages().create(params);')
        }, ['anthropic']],
        ['anthropic beta call with pom.xml only', {
            'pom.xml': pom('com.anthropic'),
            'Service.java': javaClass('client.beta().messages().create(params);')
        }, ['anthropic']],
        ['csproj only', { 'App.csproj': csproj('OpenAI'), 'Service.cs': csClass('await chat.CompleteChatAsync("hi");') }, ['openai']],

        ['manifest without a call', { 'pom.xml': pom('com.openai'), 'Service.java': javaClass('repository.create(order);') }, []],
        ['langchain4j manifest with ordinary java', { 'pom.xml': pom('dev.langchain4j'), 'Service.java': javaClass('items.stream().toList();') }, []],
        ['azure function reply with an openai manifest', {
            'App.csproj': csproj('OpenAI'),
            'Service.cs': csClass('charges.Create(options);\n        req.CreateResponse(HttpStatusCode.OK);', 'using Stripe;')
        }, ['stripe']],
        ['message repository with an anthropic manifest', {
            'App.csproj': csproj('Anthropic'),
            'Service.cs': csClass('_unitOfWork.Messages.Create(message);')
        }, []],
        ['stripe manifest alone', { 'App.csproj': csproj('Stripe.net'), 'Service.cs': csClass('orders.Create(order);') }, []],
        ['imported sdk without a call', {
            'Service.java': javaClass('factory.create(order);', 'import com.openai.client.OpenAIClient;')
        }, []],

        ['the called sdk when several are imported', {
            'Service.java': javaClass('client.messages().create(params);', 'import com.stripe.Stripe;\nimport com.openai.client.OpenAIClient;\nimport com.anthropic.client.AnthropicClient;')
        }, ['anthropic']],
        ['the openai client next to langchain4j', {
            'Service.java': javaClass('client.chat().completions().create(params);', 'import dev.langchain4j.model.chat.ChatModel;\nimport com.openai.client.OpenAIClient;')
        }, ['openai']],
        ['a non-llm sdk import', { 'Service.java': javaClass('Charge.create(params);', 'import com.stripe.model.Charge;') }, ['stripe']],
        ['spring data for a non-mongodb database', {
            'Service.java': javaClass('repository.findAll();', 'import org.springframework.data.jpa.repository.JpaRepository;')
        }, []],
        ['a namespace that only starts like an sdk', { 'Service.cs': csClass('gateway.Pay();', 'using StripeBackoffice;') }, []],

        ['python openai', { 'a.py': 'import openai\n\ndef run():\n    client.chat.completions.create(model="gpt-4o")\n' }, ['openai']],
        ['python anthropic', { 'a.py': 'from anthropic import Anthropic\n\ndef run():\n    client.messages.create(model="x")\n' }, ['anthropic']],
        ['python prefers the llm that is called', {
            'a.py': 'import stripe\nimport openai\n\ndef run():\n    client.chat.completions.create(model="gpt-4o")\n'
        }, ['openai']],
        ['typescript openai', {
            'a.ts': "import OpenAI from 'openai';\n\nfunction run() {\n  return client.chat.completions.create({ model: 'gpt-4o' });\n}\n"
        }, ['openai']],
        ['typescript prefers the llm that is called', {
            'a.ts': "import Anthropic from '@anthropic-ai/sdk';\nimport OpenAI from 'openai';\n\nfunction run() {\n  return client.chat.completions.create({ model: 'gpt-4o' });\n}\n"
        }, ['openai']],
        ['typescript finds an llm call after a split import of another sdk', {
            'a.ts': "import {\n  createClient,\n} from '@supabase/supabase-js';\nimport OpenAI from 'openai';\n\nfunction run() {\n  return client.chat.completions.create({ model: 'gpt-4o' });\n}\n"
        }, ['openai']],
        ['typescript finds a paid call below an unused llm import', {
            'a.ts': "import OpenAI from 'openai';\nimport Stripe from 'stripe';\n\nfunction pay() {\n  return stripe.charges.create({});\n}\n"
        }, ['stripe']],
        ['typescript prefers an llm with an unlisted call when it comes first', {
            'a.ts': "import { xai } from '@ai-sdk/xai';\nimport Stripe from 'stripe';\n\nfunction run() {\n  return model.generate('hi');\n}\n"
        }, ['@ai-sdk/xai']],
        ['typescript keeps the first import when the call could be either', {
            'a.ts': "import Stripe from 'stripe';\nimport { xai } from '@ai-sdk/xai';\n\nfunction pay() {\n  return stripe.customers.create({});\n}\n"
        }, ['stripe']]
    ];

    for (const [name, files, expected] of cases) {
        test(name, async () => {
            assert.deepStrictEqual(await detectProviders(files), expected);
        });
    }
});
