import { ApiProperty } from '@nestjs/swagger';

// Spec 0031 reply shapes for the OpenAPI document (AC-30). The flat item is VMMS's inbox item
// (vmms/0030) plus the additive VRMS fields (AC-27).

export class NotificationTarget {
  @ApiProperty({ enum: ['REPAIR_TICKET', 'REFERRAL', 'KNOWLEDGE_ENTRY'] })
  type!: string;

  @ApiProperty({ format: 'uuid' })
  id!: string;
}

export class InboxItemReply {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['vrms'] }) source!: 'vrms';
  @ApiProperty({ example: 'ticket.assigned' }) type!: string;
  @ApiProperty({ enum: ['REPAIR', 'VERIFICATION', 'DEADLINE', 'INTEGRATION'] })
  category!: string;
  @ApiProperty() title!: string;
  @ApiProperty() message!: string;
  @ApiProperty({ enum: ['INFO', 'WARNING', 'CRITICAL'] }) severity!: string;
  @ApiProperty() isRead!: boolean;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readAt!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  repairTicketId!: string | null;
  @ApiProperty({ type: NotificationTarget, nullable: true })
  actionTarget!: NotificationTarget | null;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The snapshot the text was filled from (repairNumber, plate, …)',
  })
  data!: Record<string, unknown>;
}

export class FlatCounts {
  @ApiProperty() total!: number;
  @ApiProperty() unread!: number;
}

export class InboxCountsReply extends FlatCounts {
  @ApiProperty({
    description:
      'Tickets with unread items; an item with no ticket counts alone',
  })
  unreadGroups!: number;
}

export class BadgeCountsReply {
  @ApiProperty() unread!: number;
  @ApiProperty() unreadGroups!: number;
}

export class GroupTicket {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() repairNumber!: string;
  @ApiProperty() plate!: string;
}

export class InboxGroupReply {
  @ApiProperty({
    format: 'uuid',
    description: 'The ticket id, or the item id for an item with no ticket',
  })
  key!: string;
  @ApiProperty({ type: GroupTicket, nullable: true })
  ticket!: GroupTicket | null;
  @ApiProperty({ type: InboxItemReply }) latest!: InboxItemReply;
  @ApiProperty({ type: [InboxItemReply], description: 'The newest 5' })
  items!: InboxItemReply[];
  @ApiProperty() itemCount!: number;
  @ApiProperty() unreadCount!: number;
}

/** `view=flat` answers this shape, `view=grouped` the grouped one (both listed). */
export class FlatInboxReply {
  @ApiProperty({ type: [InboxItemReply] }) items!: InboxItemReply[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
  @ApiProperty({ type: FlatCounts }) counts!: FlatCounts;
}

export class GroupedInboxReply {
  @ApiProperty({ type: [InboxGroupReply] }) groups!: InboxGroupReply[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
  @ApiProperty({ type: InboxCountsReply }) counts!: InboxCountsReply;
}

export class CountsReply {
  @ApiProperty({ type: InboxCountsReply }) counts!: InboxCountsReply;
}
