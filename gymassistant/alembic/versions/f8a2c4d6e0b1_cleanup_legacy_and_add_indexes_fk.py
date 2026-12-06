"""Cleanup legacy banner/exercise_set tables and add indexes + FK on user.actual_program_id

Revision ID: f8a2c4d6e0b1
Revises: a7b9c1d3e5f7
Create Date: 2026-12-06
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = 'f8a2c4d6e0b1'
down_revision: Union[str, None] = 'a7b9c1d3e5f7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if 'user' in existing_tables and 'training_program' in existing_tables:
        op.execute(sa.text(
            'UPDATE "user" SET actual_program_id = NULL '
            'WHERE actual_program_id IS NOT NULL '
            'AND actual_program_id NOT IN (SELECT id FROM training_program)'
        ))
        fk_names = {fk['name'] for fk in inspector.get_foreign_keys('user')}
        if 'fk_user_actual_program_id' not in fk_names:
            with op.batch_alter_table('user') as batch_op:
                batch_op.create_foreign_key(
                    'fk_user_actual_program_id',
                    'training_program',
                    ['actual_program_id'],
                    ['id'],
                    ondelete='SET NULL',
                )

    set_indexes = {idx['name'] for idx in inspector.get_indexes('set')} if 'set' in existing_tables else set()
    if 'set' in existing_tables and 'idx_set_training_session_id' not in set_indexes:
        op.create_index('idx_set_training_session_id', 'set', ['training_session_id'])

    ts_indexes = (
        {idx['name'] for idx in inspector.get_indexes('training_session')}
        if 'training_session' in existing_tables else set()
    )
    if 'training_session' in existing_tables and 'idx_training_session_user_date' not in ts_indexes:
        op.create_index('idx_training_session_user_date', 'training_session', ['user_id', 'date'])

    if 'exercise_set' in existing_tables:
        op.drop_table('exercise_set')
    if 'banner' in existing_tables:
        op.drop_table('banner')


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if 'banner' not in existing_tables:
        op.create_table(
            'banner',
            sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
            sa.Column('name', sa.String(length=30), nullable=False),
            sa.Column('image', sa.String(length=150), nullable=True),
            sa.Column('description', sa.Text(), nullable=True),
            sa.Column('created', sa.DateTime(), nullable=True),
            sa.Column('updated', sa.DateTime(), nullable=True),
            sa.PrimaryKeyConstraint('id'),
            sa.UniqueConstraint('name'),
        )

    if 'exercise_set' not in existing_tables:
        op.create_table(
            'exercise_set',
            sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
            sa.Column('reps', sa.Integer(), nullable=False),
            sa.Column('exercise_id', sa.Integer(), nullable=False),
            sa.Column('created', sa.DateTime(), nullable=True),
            sa.Column('updated', sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(['exercise_id'], ['exercise.id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('id'),
        )

    if 'training_session' in existing_tables:
        ts_indexes = {idx['name'] for idx in inspector.get_indexes('training_session')}
        if 'idx_training_session_user_date' in ts_indexes:
            op.drop_index('idx_training_session_user_date', table_name='training_session')

    if 'set' in existing_tables:
        set_indexes = {idx['name'] for idx in inspector.get_indexes('set')}
        if 'idx_set_training_session_id' in set_indexes:
            op.drop_index('idx_set_training_session_id', table_name='set')

    if 'user' in existing_tables:
        fk_names = {fk['name'] for fk in inspector.get_foreign_keys('user')}
        if 'fk_user_actual_program_id' in fk_names:
            with op.batch_alter_table('user') as batch_op:
                batch_op.drop_constraint('fk_user_actual_program_id', type_='foreignkey')
