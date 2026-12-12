import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { KnowledgeEntryStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import {
  CreateComponentDto,
  SynonymGroupDto,
  UpdateComponentDto,
  UpdateSynonymGroupDto,
} from './dto/lookups.dto';
import { JwtUser } from './knowledge-actor';
import {
  changeRows,
  diffFields,
  duplicateConflict,
  type FieldChange,
  isUniqueViolation,
  loadedAt,
  nameKey,
  notFound,
  staleConflict,
} from './knowledge-changes';
import { refreshSearch } from './knowledge-content';

// Spec 0044: the two lists Settings, Lookups keeps for the knowledge base: components (AC-42)
// and search word groups (AC-12). Their history sits in the knowledge change log.

const STALE = 'Someone else changed this. Reload to see their changes.';

const withCount = { _count: { select: { entries: true } } } as const;

/**
 * A component row names its component even when the name stayed (before = after), so Settings,
 * Change history can say which component was deactivated or moved. Nothing changed, no row.
 */
export function withComponentName(
  changes: FieldChange[],
  name: string,
): FieldChange[] {
  if (changes.length === 0 || changes.some((c) => c.field === 'component')) {
    return changes;
  }
  return [{ field: 'component', before: name, after: name }, ...changes];
}

@Injectable()
export class KnowledgeLookupsService {
  constructor(private readonly prisma: PrismaService) {}

  async components() {
    const rows = await this.prisma.knowledgeComponent.findMany({
      orderBy: [
        { category: { sortOrder: 'asc' } },
        { sortOrder: 'asc' },
        { name: 'asc' },
      ],
      include: { ...withCount, category: { select: { name: true } } },
    });
    return rows.map((c) => ({
      id: c.id,
      categoryId: c.categoryId,
      categoryName: c.category.name,
      name: c.name,
      isActive: c.isActive,
      sortOrder: c.sortOrder,
      entryCount: c._count.entries,
      updatedAt: c.updatedAt,
    }));
  }

  async createComponent(dto: CreateComponentDto, user: JwtUser) {
    const category = await this.prisma.issueCategory.findUnique({
      where: { id: dto.categoryId },
    });
    if (!category?.isActive) {
      throw new BadRequestException('Choose an active system.');
    }
    try {
      const { id } = await this.prisma.$transaction(async (tx) => {
        const last = await tx.knowledgeComponent.aggregate({
          where: { categoryId: dto.categoryId },
          _max: { sortOrder: true },
        });
        const created = await tx.knowledgeComponent.create({
          data: {
            categoryId: dto.categoryId,
            name: dto.name,
            nameKey: nameKey(dto.name),
            sortOrder: (last._max.sortOrder ?? 0) + 1,
          },
        });
        await tx.knowledgeEntryChange.createMany({
          data: changeRows(
            user,
            'COMPONENT_CREATED',
            { categoryId: dto.categoryId },
            [{ field: 'component', before: null, after: dto.name }],
          ),
        });
        return created;
      });
      return this.component(id);
    } catch (err) {
      if (isUniqueViolation(err)) throw this.duplicate(dto.name);
      throw err;
    }
  }

  async updateComponent(id: string, dto: UpdateComponentDto, user: JwtUser) {
    const existing = await this.prisma.knowledgeComponent.findUnique({
      where: { id },
    });
    if (!existing) throw notFound('component');
    if (dto.isActive === false && existing.isActive) {
      const used = await this.prisma.knowledgeEntry.count({
        where: {
          componentId: id,
          status: {
            in: [KnowledgeEntryStatus.ACTIVE, KnowledgeEntryStatus.DRAFT],
          },
        },
      });
      if (used > 0) {
        throw new BadRequestException(
          `Move or clear its ${used} ${used === 1 ? 'guide' : 'guides'} first.`,
        );
      }
    }
    const name = dto.name ?? existing.name;
    const changes = diffFields(
      {
        component: existing.name,
        isActive: String(existing.isActive),
        sortOrder: String(existing.sortOrder),
      },
      {
        component: name,
        isActive: String(dto.isActive ?? existing.isActive),
        sortOrder: String(dto.sortOrder ?? existing.sortOrder),
      },
    );
    try {
      await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.knowledgeComponent.updateMany({
          where: { id, updatedAt: loadedAt(dto.lastUpdatedAt) },
          data: {
            name,
            nameKey: nameKey(name),
            isActive: dto.isActive,
            sortOrder: dto.sortOrder,
          },
        });
        if (count === 0) throw staleConflict(STALE);
        // Drag to reorder: the one holding that place swaps with this one
        if (
          dto.sortOrder !== undefined &&
          dto.sortOrder !== existing.sortOrder
        ) {
          await tx.knowledgeComponent.updateMany({
            where: {
              categoryId: existing.categoryId,
              sortOrder: dto.sortOrder,
              id: { not: id },
            },
            data: { sortOrder: existing.sortOrder },
          });
        }
        await tx.knowledgeEntryChange.createMany({
          data: changeRows(
            user,
            dto.isActive === undefined || dto.isActive === existing.isActive
              ? 'COMPONENT_UPDATED'
              : 'COMPONENT_STATUS',
            { categoryId: existing.categoryId },
            withComponentName(changes, existing.name),
          ),
        });
        if (name !== existing.name) {
          const used = await tx.knowledgeEntry.findMany({
            where: { componentId: id },
            select: { id: true },
          });
          await refreshSearch(
            tx,
            used.map((e) => e.id),
          );
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw this.duplicate(name);
      throw err;
    }
    return this.component(id);
  }

  private async component(id: string) {
    return (await this.components()).find((c) => c.id === id)!;
  }

  private duplicate(name: string) {
    return duplicateConflict(`This system already has a component '${name}'.`);
  }

  synonyms() {
    return this.prisma.knowledgeSynonymGroup.findMany({
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        words: true,
        updatedByEmail: true,
        updatedAt: true,
      },
    });
  }

  /** One word, one group: checked under a lock, so two saves can't share a word. */
  private async assertWordsFree(
    tx: Prisma.TransactionClient,
    words: string[],
    exceptId?: string,
  ) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('knowledge_synonyms'))`;
    const clash = await tx.knowledgeSynonymGroup.findFirst({
      where: {
        words: { hasSome: words },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
    });
    if (!clash) return;
    const word = words.find((w) => clash.words.includes(w));
    throw new ConflictException({
      statusCode: 409,
      code: 'WORD_TAKEN',
      message: `'${word}' is already in the group '${clash.words.join(', ')}'.`,
    });
  }

  private log(
    tx: Prisma.TransactionClient,
    user: JwtUser,
    action: 'SYNONYMS_CREATED' | 'SYNONYMS_UPDATED' | 'SYNONYMS_DELETED',
    before: string[] | null,
    after: string[] | null,
  ) {
    return tx.knowledgeEntryChange.createMany({
      data: changeRows(user, action, {}, [
        {
          field: 'words',
          before: before?.join(', ') ?? null,
          after: after?.join(', ') ?? null,
        },
      ]),
    });
  }

  async createSynonyms(dto: SynonymGroupDto, user: JwtUser) {
    this.assertSize(dto.words);
    return this.prisma.$transaction(async (tx) => {
      await this.assertWordsFree(tx, dto.words);
      const group = await tx.knowledgeSynonymGroup.create({
        data: {
          words: dto.words,
          createdByEmail: user.email,
          updatedByEmail: user.email,
        },
      });
      await this.log(tx, user, 'SYNONYMS_CREATED', null, dto.words);
      return group;
    });
  }

  async updateSynonyms(id: string, dto: UpdateSynonymGroupDto, user: JwtUser) {
    this.assertSize(dto.words);
    return this.prisma.$transaction(async (tx) => {
      await this.assertWordsFree(tx, dto.words, id);
      const before = await tx.knowledgeSynonymGroup.findUnique({
        where: { id },
      });
      if (!before) throw notFound('word group');
      const { count } = await tx.knowledgeSynonymGroup.updateMany({
        where: { id, updatedAt: loadedAt(dto.lastUpdatedAt) },
        data: { words: dto.words, updatedByEmail: user.email },
      });
      if (count === 0) throw staleConflict(STALE);
      await this.log(tx, user, 'SYNONYMS_UPDATED', before.words, dto.words);
      return tx.knowledgeSynonymGroup.findUniqueOrThrow({ where: { id } });
    });
  }

  async deleteSynonyms(id: string, user: JwtUser) {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.knowledgeSynonymGroup.findUnique({
        where: { id },
      });
      if (!before) throw notFound('word group');
      await tx.knowledgeSynonymGroup.delete({ where: { id } });
      await this.log(tx, user, 'SYNONYMS_DELETED', before.words, null);
    });
  }

  /** Repeats are removed before the DTO limits, so check what is left. */
  private assertSize(words: string[]) {
    if (words.length < 2) {
      throw new BadRequestException('A group needs 2 to 10 words.');
    }
  }
}
