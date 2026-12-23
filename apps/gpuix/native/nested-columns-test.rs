//! Regression check for deeply nested flex columns freezing layout.
//!
//! A column is measured both with and without a definite parent width. The
//! layout cache used to keep one answer per slot, so the two answers evicted
//! each other and nested columns re-measured their whole subtree at every
//! level: 18 nested columns over two short texts took over three million
//! leaf measurements. The vendored taffy in the zed fork keeps both answers
//! (see vendor/taffy/PATCHES.md there). This counts leaf measurements and
//! requires the count to stay flat as depth grows.
//!
//! Run by nested-columns-test.py against the taffy rlib update.sh built.

use std::cell::Cell;
use std::rc::Rc;
use taffy::prelude::*;

fn column(tree: &mut TaffyTree<Rc<Cell<usize>>>, children: &[NodeId]) -> NodeId {
    tree.new_with_children(
        Style {
            display: Display::Flex,
            flex_direction: FlexDirection::Column,
            ..Default::default()
        },
        children,
    )
    .unwrap()
}

/// Leaf measurements to lay out `depth` nested columns over two short texts
/// in a definite-size root, like a window. With `sibling`, each column also
/// holds one text beside the next column.
fn leaf_measurements(depth: usize, sibling: bool) -> usize {
    let count = Rc::new(Cell::new(0usize));
    let mut tree: TaffyTree<Rc<Cell<usize>>> = TaffyTree::new();
    tree.disable_rounding();
    let text = |tree: &mut TaffyTree<Rc<Cell<usize>>>| {
        tree.new_leaf_with_context(Style::default(), count.clone())
            .unwrap()
    };
    let (a, b) = (text(&mut tree), text(&mut tree));
    let mut node = column(&mut tree, &[a, b]);
    for _ in 1..depth {
        node = if sibling {
            let t = text(&mut tree);
            column(&mut tree, &[node, t])
        } else {
            column(&mut tree, &[node])
        };
    }
    let root = tree
        .new_with_children(
            Style {
                display: Display::Flex,
                flex_direction: FlexDirection::Column,
                size: Size {
                    width: length(800.0),
                    height: length(600.0),
                },
                ..Default::default()
            },
            &[node],
        )
        .unwrap();
    tree.compute_layout_with_measure(root, Size::MAX_CONTENT, |_, _, _, ctx, _| {
        if let Some(c) = ctx {
            c.set(c.get() + 1);
        }
        Size {
            width: 50.0,
            height: 20.0,
        }
    })
    .unwrap();
    // Layout results are the plain ones: the root fills its size and the
    // innermost column stacks the two 20px texts.
    assert_eq!(tree.layout(root).unwrap().size.width, 800.0);
    assert_eq!(tree.layout(root).unwrap().size.height, 600.0);
    count.get()
}

#[test]
fn nested_columns_measure_flat() {
    let shallow = leaf_measurements(1, false);
    let deep = leaf_measurements(18, false);
    assert!(
        deep <= shallow + 8,
        "18 nested columns took {deep} leaf measurements, 1 column took {shallow}: \
         the cache is evicting answers again"
    );
    assert!(deep < 100, "18 nested columns took {deep} leaf measurements");
}

#[test]
fn nested_columns_with_siblings_measure_linear() {
    let shallow = leaf_measurements(1, true);
    let deep = leaf_measurements(18, true);
    // One extra text per level may add a few measurements per level, never
    // double the total per level.
    assert!(
        deep <= shallow + 17 * 16,
        "18 nested columns with siblings took {deep} leaf measurements, \
         1 column took {shallow}"
    );
}
