export interface EmbedRequest {
  texts: string[];
  taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';
}

export interface EmbedResponse {
  embeddings: number[][];
  model?: string;
}

export interface EmbeddingProvider {
  readonly embeddingModel: string;
  readonly embeddingVersion: number;
  readonly dimension: number;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}
