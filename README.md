# NFS-e Nacional para clínicas

Biblioteca e CLI para adicionar emissão de Nota Fiscal de Serviço eletrônica ao servidor de uma clínica. O módulo monta uma DPS no leiaute **1.02**, assina com certificado A1, transmite por mTLS à SEFIN Nacional e recupera a nota pela DPS após uma resposta incerta.

| Controle do documento | Registro |
| --- | --- |
| Autoria | Juan Lourenço |
| Versão | 1.0 |
| Histórico | 10/12/2026: publicação inicial |

## Para o médico ou gestor

Entregue este repositório à equipe do seu sistema. Peça à contabilidade que confirme a habilitação do prestador no Emissor Nacional, o cadastro municipal, os códigos de serviço e a tributação da clínica. A equipe implanta o módulo no servidor e comprova a emissão em Produção Restrita antes de liberar a ação à recepção.

O exemplo representa um atendimento fictício, com o tomador como destinatário. Seus códigos e percentuais são apenas dados de demonstração. O JSON do exemplo é bloqueado para transmissão pela CLI.

## Teste local

Pré-requisitos para emissão e validação. Node.js 24+, npm, OpenSSL 3+ e o executável xmllint (libxml2). O comando de geração sem XSD requer somente Node.js e as dependências do projeto.

~~~bash
git clone https://github.com/shimavera/nfse-nacional-clinicas.git
cd nfse-nacional-clinicas
npm ci
npm test
npm run nfse -- gerar exemplos/consulta-ficticia.json
~~~

O último comando exibe uma DPS sem assinatura e roda inteiramente local. Os testes geram um certificado temporário e simulam os retornos fiscais.

## Produção Restrita

1. Confirme com a contabilidade quem é o prestador fiscal, CPF ou CNPJ, e quais municípios entram como emissor, local da prestação e incidência. Revise inscrição municipal, código nacional e municipal, NBS quando aplicável, regime, retenções, deduções e grupos de IBS/CBS. Use o Anexo I, regras de negócio e parâmetros municipais como referência. [Portal Nacional da NFS-e](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita)
2. Configure um certificado ICP-Brasil A1 autorizado para o prestador. Mantenha o arquivo PFX e sua senha no servidor, fora da pasta de código. Injete a senha com o gerenciador de segredos da aplicação.
3. Baixe e extraia o pacote **1.02** completo para o ambiente escolhido. Os XSD referenciam arquivos vizinhos. Em homologação, use o pacote de Produção Restrita. Em produção, use o pacote do Ambiente 2. [Esquemas de homologação](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita) · [Esquemas de produção](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/documentacao-atual)
4. Monte um JSON privado a partir da estrutura do exemplo. Use uma série separada para o sistema, dentro de 00001 a 49999, e um número de DPS único por prestador, ambiente e série. Mantenha CPF, CNPJ, série e valores monetários como strings. Use dois decimais, com ponto. A competência é a data fiscal aplicável ao serviço, enquanto a hora de emissão vem do relógio do servidor.
5. Configure, transmita e confira o XML retornado. A nota de Produção Restrita serve para teste e não tem valor fiscal.

~~~bash
export NFSE_AMBIENTE=restrita
export NFSE_PFX='/caminho/privado/emitente.pfx'
export NFSE_DADOS='/caminho/privado/notas'
export NFSE_XSD_DPS='/caminho/xsd/1.02/DPS_v1.02.xsd'
export NFSE_XSD_NFSE='/caminho/xsd/1.02/NFSe_v1.02.xsd'
# NFSE_PFX_SENHA deve chegar ao processo pelo gerenciador de segredos.
npm run nfse -- emitir '/caminho/privado/dps.json'
~~~

O comando grava a DPS assinada antes do POST e salva a nota autorizada como nfse.xml. Para consultar após falha, use o identificador do registro já criado.

~~~bash
npm run nfse -- recuperar '<idDps>'
~~~

Um 404 logo após uma falha de comunicação pode exigir nova consulta. Preserve a DPS assinada e seu número e mantenha a operação pendente até esclarecer o resultado. A CLI reserva aquele ID localmente e bloqueia um segundo envio. Em caso de rejeição explícita que exija correção, verifique a situação na SEFIN e trate a reemissão como operação aprovada no sistema da clínica, preservando o histórico.

Se o OpenSSL informar erro de cifra antiga ao ler um PFX autorizado, configure NFSE_PFX_LEGADO=1 para extrair o certificado com o provedor legado do OpenSSL. A validação TLS do servidor continua habilitada.

## Integração ao sistema e entrada em produção

- Instale o módulo no backend. Importe criarDps, assinarDps, validarXsd e criarClienteSefin a partir de src/index.js. Use emitir para transmitir, recuperarPorDps para reconciliar e consultarNota para consultar pela chave. A CLI em src/cli.js mostra a sequência completa.
- Conecte a ação de emissão ao atendimento ou ao recebível. Mostre o prestador, o tomador, o valor, o serviço e a competência para confirmação. Reserve série e número em uma transação do banco e mantenha uma chave única por operação de negócio, além do ID da DPS. O diretório local da CLI atende a execução em uma máquina. Para múltiplas instâncias, use a persistência e o controle de concorrência do próprio sistema.
- Use o gerador como ponto de partida para o cenário do exemplo. Para regras especiais, retenções federais, outros destinatários ou campos exigidos de IBS/CBS, monte a DPS 1.02 conforme o Anexo I e passe o XML pelos mesmos métodos de assinatura, XSD e transporte. A configuração fiscal real depende do prestador, do serviço, do município, do regime e da competência.
- Mantenha XMLs, PFX e senha fora do repositório e dos logs. A saída da CLI contém identificadores fiscais para operação local e exige acesso restrito. Use uma descrição fiscal suficiente, sem diagnóstico, prontuário ou detalhe clínico desnecessário.
- Após homologar emissão, rejeição e recuperação, separe os segredos e diretórios de produção. Selecione NFSE_AMBIENTE=producao e, para transmitir pela CLI, NFSE_CONFIRMAR_PRODUCAO=SIM. O cliente usa o endpoint v2 do Ambiente 2. Confira a primeira emissão autorizada e a chave no Emissor Nacional. [Endereços oficiais da API](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/apis-prod-restrita-e-producao/apis-prod-restrita-e-producao)
- Para cancelamento, siga o Anexo II e confirme o evento aceito antes de atualizar a situação da nota. Para DANFSe, use o XML autorizado e as orientações atuais do portal. O exemplo entrega emissão original, consulta e recuperação do XML. [Manual do Emissor Público](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/manual-contribuintes-emissor-publico-api-snnfse-v1.0-20250317.pdf)

## Validação

O projeto passou por testes locais de montagem, assinatura A1, XSD oficial 1.02, mTLS, rejeição e recuperação. A autorização pela SEFIN deve ser validada pela equipe da clínica em Produção Restrita, com seu cadastro fiscal e certificado próprios.

## Licença

Copyright (c) 2026 Juan Lourenço. O código e a documentação deste repositório estão sob a [licença MIT](LICENSE).
